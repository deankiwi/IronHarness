import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import { createStore, cagePaths } from '../src/core/store.js';
import { create as createUI } from '../src/ui/index.js';

let home, store, ui, base, token, proxy, decided;
// Same shape as src/mcp listTools().
const TOOLS = [{ name: 'fs__read', server: 'fs', tool: 'read', description: '', server_enabled: false,
                 tool_enabled: false, enabled: false, connected: false }];

before(async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-cage-ui-'));
  process.env.PI_CAGE_HOME = home;
  const paths = cagePaths(home);
  store = createStore(paths);
  store.update(p => { p.mcp.servers.fs = { command: 'x', enabled: false, tools: {} }; });
  proxy = Object.assign(new EventEmitter(), {
    listPending: () => [{ id: 'p1', host: 'github.com', port: 443, ts: 1 }],
    decide: (id, action, opts) => { decided = { id, action, opts }; return id === 'p1'; },
  });
  ui = createUI({ store, paths, proxy, port: 0, extras: { mcp: { listTools: () => TOOLS } } });
  await ui.start();
  base = `http://127.0.0.1:${ui.port}`;
  token = store.token();
});
after(async () => { await ui.stop(); fs.rmSync(home, { recursive: true, force: true }); });

function req(method, p, { headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const r = http.request(base + p, { method, headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...headers } }, res => {
      let b = ''; res.on('data', d => b += d);
      res.on('end', () => { let json; try { json = JSON.parse(b); } catch {} resolve({ status: res.statusCode, headers: res.headers, body: b, json }); });
    });
    r.on('error', reject);
    if (body) r.write(JSON.stringify(body));
    r.end();
  });
}
const cookie = () => ({ cookie: `cage_token=${token}` });
const origin = () => ({ origin: base });

test('missing or wrong token -> 401', async () => {
  assert.equal((await req('GET', '/api/state')).status, 401);
  assert.equal((await req('GET', '/')).status, 401);
  assert.equal((await req('GET', '/?token=nope')).status, 401);
  assert.equal((await req('GET', '/api/state', { headers: { cookie: 'cage_token=nope' } })).status, 401);
});

test('?token= sets HttpOnly SameSite=Strict cookie', async () => {
  const r = await req('GET', '/?token=' + token);
  assert.equal(r.status, 302);
  const c = r.headers['set-cookie'][0];
  assert.match(c, /HttpOnly/); assert.match(c, /SameSite=Strict/);
  const page = await req('GET', '/', { headers: cookie() });
  assert.equal(page.status, 200);
  assert.match(page.body, /pi-cage/);
});

test('bad Origin or Host rejected', async () => {
  const r = await req('POST', '/api/network', { headers: { ...cookie(), origin: 'http://evil.com' }, body: { enabled: false } });
  assert.equal(r.status, 403);
  const r2 = await req('POST', '/api/network', { headers: cookie(), body: { enabled: false } });
  assert.equal(r2.status, 403, 'browser POST without Origin');
  const r3 = await req('GET', '/api/state', { headers: { ...cookie(), host: 'evil.com:7070' } });
  assert.equal(r3.status, 403, 'DNS rebinding host');
  assert.equal(store.get().network.enabled, true);
});

test('state includes pending and tools', async () => {
  const r = await req('GET', '/api/state', { headers: cookie() });
  assert.equal(r.status, 200);
  assert.equal(r.json.pending[0].host, 'github.com');
  assert.deepEqual(r.json.tools, TOOLS);
});

test('policy editing via API', async () => {
  const H = { ...cookie(), ...origin() };
  assert.equal((await req('POST', '/api/network', { headers: H, body: { enabled: false, lan_default: false } })).status, 200);
  assert.equal(store.get().network.enabled, false);
  assert.equal(store.get().network.lan_default, false);
  await req('POST', '/api/list', { headers: H, body: { list: 'allow', op: 'add', host: 'GitHub.com' } });
  await req('POST', '/api/list', { headers: H, body: { list: 'temp', op: 'add', host: 'pypi.org', minutes: 30 } });
  await req('POST', '/api/list', { headers: H, body: { list: 'deny', op: 'add', host: '*.ads.example' } });
  let n = store.get().network;
  assert.deepEqual(n.allow, ['github.com']);
  assert.equal(n.temp[0].host, 'pypi.org');
  assert.deepEqual(n.deny, ['*.ads.example']);
  assert.equal((await req('POST', '/api/list', { headers: H, body: { list: 'allow', op: 'add', host: 'bad host!' } })).status, 400);
  await req('POST', '/api/list', { headers: H, body: { list: 'allow', op: 'remove', host: 'github.com' } });
  assert.deepEqual(store.get().network.allow, []);

  await req('POST', '/api/mcp', { headers: H, body: { server: 'fs', enabled: true } });
  await req('POST', '/api/mcp', { headers: H, body: { server: 'fs', tool: 'write', enabled: false } });
  assert.equal(store.get().mcp.servers.fs.enabled, true);
  assert.equal(store.get().mcp.servers.fs.tools.write, false);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-cage-mnt-'));
  const a = await req('POST', '/api/mounts', { headers: H, body: { op: 'add', host_path: dir, mode: 'ro' } });
  assert.equal(a.status, 200);
  await req('POST', '/api/mounts', { headers: H, body: { op: 'mode', name: a.json.name, mode: 'rw' } });
  assert.equal(store.get().mounts[0].mode, 'rw');
  assert.equal((await req('POST', '/api/mounts', { headers: H, body: { op: 'add', host_path: home } })).status, 400, 'cage home refused');
  await req('POST', '/api/mounts', { headers: H, body: { op: 'remove', name: a.json.name } });
  assert.deepEqual(store.get().mounts, []);
  fs.rmSync(dir, { recursive: true });
});

test('decide and bearer auth', async () => {
  const r = await req('POST', '/api/decide', { headers: { authorization: 'Bearer ' + token }, body: { id: 'p1', action: 'allow-temp', minutes: 15 } });
  assert.equal(r.status, 200);
  assert.deepEqual(decided, { id: 'p1', action: 'allow-temp', opts: { minutes: 15, remember: false } });
  assert.equal((await req('POST', '/api/decide', { headers: { authorization: 'Bearer ' + token }, body: { id: 'zz', action: 'deny' } })).status, 404);
});

test('log tail and SSE events', async () => {
  store.log({ kind: 'net', host: 'a.com', decision: 'allow' });
  const l = await req('GET', '/api/log?n=5', { headers: cookie() });
  assert.equal(l.json.at(-1).host, 'a.com');

  const got = await new Promise((resolve, reject) => {
    const r = http.get(base + '/api/events', { headers: cookie() }, res => {
      let b = '';
      res.on('data', d => {
        b += d;
        if (b.includes('event: pending') && b.includes('event: policy') && b.includes('event: log')) { r.destroy(); resolve(b); }
      });
      setTimeout(() => {
        proxy.emit('pending', { id: 'p2', host: 'x.com', port: 443 });
        store.update(p => { p.network.enabled = true; });
        store.log({ kind: 'net', host: 'b.com', decision: 'deny' });
      }, 50);
    });
    r.on('error', e => { if (e.code !== 'ECONNRESET') reject(e); });
  });
  assert.match(got, /x\.com/);
});

test('lan mode accepts configured LAN host, still needs token', async () => {
  const lanUi = createUI({ store, paths: store.paths, port: 0, lan: true, allowHosts: ['cagepi.local', '192.168.1.50'] });
  await lanUi.start();
  try {
    const get = headers => new Promise((res, rej) => http.get({ host: '127.0.0.1', port: lanUi.port, path: '/api/state', headers }, r => { r.resume(); res(r.statusCode); }).on('error', rej));
    assert.equal(await get({ host: `192.168.1.50:${lanUi.port}` }), 401);
    assert.equal(await get({ host: `cagepi.local:${lanUi.port}`, authorization: `Bearer ${token}` }), 200);
    assert.equal(await get({ host: `evil.com:${lanUi.port}`, authorization: `Bearer ${token}` }), 403);
    assert.equal(await get({ host: `0.0.0.0:${lanUi.port}`, authorization: `Bearer ${token}` }), 403);
    assert.match(lanUi.lanUrls[0], /^http:\/\/cagepi\.local:\d+\/\?token=/);
  } finally { await lanUi.stop(); }
  // default (non-lan) instance rejects the LAN name
  const r = await req('GET', '/api/state', { headers: { authorization: `Bearer ${token}`, host: `192.168.1.50:${ui.port}` } });
  assert.equal(r.status, 403);
});

test('add and remove MCP servers via API', async () => {
  const H = { authorization: `Bearer ${token}` };
  let r = await req('POST', '/api/mcp/servers', { headers: H, body: { op: 'add', name: 'demo', command: 'node', args: ['x.js'] } });
  assert.equal(r.status, 200);
  assert.deepEqual(store.get().mcp.servers.demo, { enabled: false, tools: {}, command: 'node', args: ['x.js'] });
  assert.equal((await req('POST', '/api/mcp/servers', { headers: H, body: { op: 'add', name: 'demo', command: 'x' } })).status, 409);
  assert.equal((await req('POST', '/api/mcp/servers', { headers: H, body: { op: 'add', name: 'a__b', command: 'x' } })).status, 400);
  assert.equal((await req('POST', '/api/mcp/servers', { headers: H, body: { op: 'add', name: 'u', url: 'file:///x' } })).status, 400);
  r = await req('POST', '/api/mcp/servers', { headers: H, body: { op: 'remove', name: 'demo' } });
  assert.equal(r.status, 200);
  assert.equal(store.get().mcp.servers.demo, undefined);
});
