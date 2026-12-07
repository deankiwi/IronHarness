import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { cagePaths, createStore } from '../src/core/store.js';
import { create as createGateway } from '../src/mcp/index.js';

const DEMO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../examples/demo-mcp-server.js');

let home, paths, store, gw, sid;

function rpc(body, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath: paths.mcpSock, path: '/mcp', method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream',
                 ...(sid ? { 'mcp-session-id': sid } : {}), ...headers } }, res => {
      let b = ''; res.on('data', c => b += c);
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: b ? JSON.parse(b) : null }));
    });
    req.on('error', reject);
    req.end(JSON.stringify(body));
  });
}
let nextId = 1;
const call = async (method, params) => (await rpc({ jsonrpc: '2.0', id: nextId++, method, params })).body;
const names = async () => (await call('tools/list')).result.tools.map(t => t.name).sort();

// Open the GET SSE stream and collect messages.
function listen() {
  const msgs = [];
  let res;
  const ready = new Promise(ok => {
    const req = http.request({ socketPath: paths.mcpSock, path: '/mcp', method: 'GET',
      headers: { accept: 'text/event-stream', 'mcp-session-id': sid } }, r => {
      res = r; let buf = '';
      r.on('data', c => {
        buf += c;
        let i; while ((i = buf.indexOf('\n\n')) >= 0) {
          const ev = buf.slice(0, i); buf = buf.slice(i + 2);
          const d = ev.split('\n').filter(l => l.startsWith('data:')).map(l => l.slice(5).trim()).join('');
          if (d) msgs.push(JSON.parse(d));
        }
      });
      ok();
    });
    req.end();
  });
  return { msgs, ready, close: () => res?.destroy() };
}
const until = async (fn, ms = 3000) => {
  const t = Date.now();
  while (!fn()) { if (Date.now() - t > ms) throw new Error('timeout'); await new Promise(r => setTimeout(r, 20)); }
};

before(async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-cage-mcp-'));
  paths = cagePaths(home);
  store = createStore(paths);
  store.update(p => { p.mcp.servers.demo = { command: process.execPath, args: [DEMO], enabled: true }; });
  gw = createGateway({ store, paths });
  await gw.start();
  await gw.ready();
  const init = await rpc({ jsonrpc: '2.0', id: 0, method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } } });
  assert.equal(init.status, 200);
  assert.ok(init.body.result.capabilities.tools.listChanged);
  sid = init.headers['mcp-session-id'];
  assert.ok(sid);
  assert.equal((await rpc({ jsonrpc: '2.0', method: 'notifications/initialized' })).status, 202);
});

after(async () => {
  await gw?.stop();
  fs.rmSync(home, { recursive: true, force: true });
});

test('discovered tools are stored in policy as disabled and hidden', async () => {
  assert.deepEqual(store.get().mcp.servers.demo.tools, { echo: false, time: false, write_note: false });
  assert.deepEqual(await names(), []);
  const all = gw.listTools();
  assert.equal(all.length, 3);
  assert.ok(all.every(t => !t.enabled && t.connected && t.server === 'demo'));
  assert.equal(gw.listServers()[0].status, 'ready');
});

test('enabling a tool exposes it, fires list_changed, and the call works and is logged', async () => {
  const sse = listen();
  await sse.ready;
  store.update(p => { p.mcp.servers.demo.tools.echo = true; });
  await until(() => sse.msgs.some(m => m.method === 'notifications/tools/list_changed'));
  assert.deepEqual(await names(), ['demo__echo']);
  const r = await call('tools/call', { name: 'demo__echo', arguments: { text: 'hi' } });
  assert.equal(r.result.content[0].text, 'echo: hi');
  const log = fs.readFileSync(paths.log, 'utf8').trim().split('\n').map(JSON.parse);
  assert.ok(log.some(e => e.type === 'mcp' && e.action === 'call' && e.tool === 'echo' && e.allowed && e.ok));
  assert.ok(gw.listTools().find(t => t.name === 'demo__echo').enabled);
  sse.close();
});

test('disabling a tool hides it, fires list_changed, and blocks a cached call', async () => {
  const sse = listen();
  await sse.ready;
  store.update(p => { p.mcp.servers.demo.tools.echo = false; });
  await until(() => sse.msgs.some(m => m.method === 'notifications/tools/list_changed'));
  assert.deepEqual(await names(), []);
  const r = await call('tools/call', { name: 'demo__echo', arguments: { text: 'hi' } });
  assert.equal(r.error.code, -32602);
  assert.match(r.error.message, /not enabled/);
  const log = fs.readFileSync(paths.log, 'utf8').trim().split('\n').map(JSON.parse);
  assert.ok(log.some(e => e.type === 'mcp' && e.action === 'call' && e.allowed === false && e.tool === 'demo__echo'));
  sse.close();
});

test('disabling the server hides its enabled tools and blocks calls', async () => {
  store.update(p => { p.mcp.servers.demo.tools.time = true; });
  assert.deepEqual(await names(), ['demo__time']);
  store.update(p => { p.mcp.servers.demo.enabled = false; });
  assert.deepEqual(await names(), []);
  assert.ok((await call('tools/call', { name: 'demo__time' })).error);
  assert.equal(gw.listServers()[0].status, 'disabled');
  assert.ok(gw.listTools().every(t => !t.enabled));
  // Re-enable: reconnects and the previously enabled tool comes back.
  store.update(p => { p.mcp.servers.demo.enabled = true; });
  await gw.ready();
  assert.deepEqual(await names(), ['demo__time']);
  const r = await call('tools/call', { name: 'demo__time', arguments: {} });
  assert.match(r.result.content[0].text, /^\d{4}-\d\d-\d\dT/);
});

test('unknown session gets 404, unknown method an error', async () => {
  assert.equal((await rpc({ jsonrpc: '2.0', id: 99, method: 'tools/list' }, { 'mcp-session-id': 'nope' })).status, 404);
  assert.equal((await call('resources/list')).error.code, -32601);
});

test('http upstream (SSE replies) is aggregated too', async () => {
  const tools = [{ name: 'shout', description: 'Upper-case', inputSchema: { type: 'object' } }];
  const up = http.createServer((req, res) => {
    let b = ''; req.on('data', c => b += c); req.on('end', () => {
      if (req.method !== 'POST') { res.writeHead(200); return res.end(); }
      const m = JSON.parse(b);
      if (m.id === undefined) { res.writeHead(202); return res.end(); }
      const result = m.method === 'initialize' ? { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'h', version: '0' } }
        : m.method === 'tools/list' ? { tools }
        : { content: [{ type: 'text', text: String(m.params.arguments.text).toUpperCase() }] };
      res.writeHead(200, { 'content-type': 'text/event-stream', 'mcp-session-id': 's1' });
      res.end(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: m.id, result })}\n\n`);
    });
  });
  await new Promise(ok => up.listen(0, '127.0.0.1', ok));
  store.update(p => { p.mcp.servers.web = { url: `http://127.0.0.1:${up.address().port}/mcp`, enabled: true }; });
  await gw.ready();
  assert.deepEqual(store.get().mcp.servers.web.tools, { shout: false });
  store.update(p => { p.mcp.servers.web.tools.shout = true; });
  assert.ok((await names()).includes('web__shout'));
  const r = await call('tools/call', { name: 'web__shout', arguments: { text: 'hey' } });
  assert.equal(r.result.content[0].text, 'HEY');
  store.update(p => { delete p.mcp.servers.web; });
  assert.ok(!(await names()).includes('web__shout'));
  up.closeAllConnections(); up.close();
});
