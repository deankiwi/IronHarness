// End to end: host daemon (in-process) + `cage` CLI + real pi in the sandbox + mock model.
// Needs bwrap, socat, python3, unprivileged userns and pi in vendor/ (cage run installs it).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { cagePaths } from '../src/core/store.js';
import { startHost } from '../src/host.js';
import { hasBin } from '../src/sandbox/bins.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CAGE = path.join(ROOT, 'bin/cage.js');
const DEMO = path.join(ROOT, 'examples/demo-mcp-server.js');
const skip = !(hasBin('bwrap') && hasBin('socat')) && 'bwrap/socat not available';

// Short home: unix socket paths are limited to 108 bytes.
const home = fs.mkdtempSync('/tmp/pce-');
const paths = cagePaths(home);
const share = fs.mkdtempSync(path.join(os.tmpdir(), 'pce-share-'));
let host, base, token;

const env = { ...process.env, PI_CAGE_HOME: home };
delete env.CAGE_MODEL_SCRIPT;

function cage(args, { wait = true } = {}) {
  const child = spawn(process.execPath, [CAGE, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '', err = '';
  child.stdout.on('data', d => out += d); child.stderr.on('data', d => err += d);
  const done = new Promise(res => child.on('close', code => res({ code, out, err })));
  return wait ? done : { child, done };
}
const pi = (args, opts) => cage(['run', '--', ...args], opts);

// Script the mock model: prompt matching `match` makes it call `tool` with `args`.
function script(rules) {
  fs.writeFileSync(path.join(home, 'model-script.json'), JSON.stringify(rules.map(([match, name, args]) => ({ match, tool: { name, arguments: args } }))));
}

function api(method, p, body) {
  return new Promise((resolve, reject) => {
    const req = http.request(`${base}${p}`, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' } }, res => {
      let b = ''; res.on('data', c => b += c);
      res.on('end', () => resolve({ status: res.statusCode, json: (() => { try { return JSON.parse(b); } catch {} })() }));
    });
    req.on('error', reject);
    req.end(body ? JSON.stringify(body) : undefined);
  });
}

async function until(fn, ms = 30000, what = 'condition') {
  const end = Date.now() + ms;
  while (Date.now() < end) { const v = await fn(); if (v) return v; await new Promise(r => setTimeout(r, 100)); }
  throw new Error(`timed out waiting for ${what}`);
}
const logLines = () => fs.readFileSync(paths.log, 'utf8').trim().split('\n').map(l => JSON.parse(l));

async function internetWorks() {
  return new Promise(res => {
    const s = net.connect({ host: 'example.com', port: 80, timeout: 4000 });
    s.on('connect', () => { s.destroy(); res(true); });
    s.on('error', () => res(false)); s.on('timeout', () => { s.destroy(); res(false); });
  });
}
const lanIP = () => Object.values(os.networkInterfaces()).flat()
  .find(a => a && !a.internal && (a.family === 'IPv4' || a.family === 4) && /^(10|192\.168|172\.(1[6-9]|2\d|3[01]))\./.test(a.address))?.address;

before(async () => {
  if (skip) return;
  host = await startHost({ paths, port: 0 });
  base = `http://127.0.0.1:${host.ui.port}`;
  token = host.store.token();
});
after(async () => {
  await host?.stop();
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(share, { recursive: true, force: true });
});

test('daemon is visible to the CLI', { skip }, async () => {
  assert.equal(fs.readFileSync(paths.pidfile, 'utf8').trim(), String(process.pid));
  const s = await cage(['status']);
  assert.equal(s.code, 0, s.err);
  assert.match(s.out, /running \(pid \d+\)/);
  const u = await cage(['ui']);
  assert.match(u.out, new RegExp(`token=${token}`));
});

test('(a) unknown host -> pending prompt -> approve via API -> request succeeds', { skip }, async () => {
  let url, expect, target, srv;
  if (!process.env.CAGE_E2E_LOCAL_NET && await internetWorks()) {
    url = 'http://example.com/'; expect = /Example Domain/; target = 'example.com';
  } else {
    const ip = lanIP();
    assert.ok(ip, 'no internet and no LAN IP to test with');
    srv = http.createServer((q, r) => r.end('hello from the LAN')).listen(0, ip);
    await new Promise(r => srv.once('listening', r));
    url = `http://${ip}:${srv.address().port}/`; expect = /hello from the LAN/; target = ip;
    await api('POST', '/api/network', { lan_default: false });
    host.store.update(p => { p.network.ports.push(srv.address().port); }); // test-only port opening
  }
  try {
    script([['^net-test', 'bash', { command: `curl -s -m 50 ${url}` }]]);
    const run = pi(['-p', 'net-test'], { wait: false });
    const pend = await until(async () => (await api('GET', '/api/state')).json.pending.find(p => p.host === target), 30000, 'pending prompt');
    assert.equal((await api('POST', '/api/decide', { id: pend.id, action: 'allow' })).status, 200);
    const r = await run.done;
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, expect);
    assert.ok(host.store.get().network.allow.includes(target));
    const log = logLines().filter(e => e.host === target);
    assert.ok(log.some(e => e.decision === 'pending'));
    assert.ok(log.some(e => e.decision === 'user-allow'));
    assert.ok(log.some(e => e.decision === 'allow' && e.reason === 'allow-list'));
  } finally { srv?.close(); }
});

test('(b) MCP demo tool: blocked while disabled, works once enabled', { skip }, async () => {
  let r = await cage(['mcp', 'add', 'demo', '--', process.execPath, DEMO]);
  assert.equal(r.code, 0, r.err);
  assert.equal((await cage(['mcp', 'enable', 'demo'])).code, 0);
  await until(async () => { await host.mcp.ready(); return 'echo' in (host.store.get().mcp.servers.demo.tools || {}); }, 15000, 'tool discovery');
  assert.equal(host.store.get().mcp.servers.demo.tools.echo, false, 'new tools start disabled');

  // Disabled: pi is not offered the tool, and a raw call through the gateway is refused host-side.
  script([['^mcp-try', 'mcp__demo__echo', { text: 'cage-mcp-ping' }],
          ['^mcp-raw', 'bash', { command: `curl -s -X POST -H 'content-type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"demo__echo","arguments":{"text":"cage-mcp-ping"}}}' http://mcp.cage.internal/mcp` }]]);
  r = await pi(['-p', 'mcp-try']);
  assert.doesNotMatch(r.out, /echo: cage-mcp-ping/);
  r = await pi(['-p', 'mcp-raw']);
  assert.match(r.out, /not enabled in pi-cage/);
  assert.doesNotMatch(r.out, /echo: cage-mcp-ping/);
  assert.ok(logLines().some(e => e.type === 'mcp' && e.action === 'call' && e.tool === 'demo__echo' && e.allowed === false));

  assert.equal((await cage(['mcp', 'enable', 'demo', 'echo'])).code, 0);
  r = await pi(['-p', 'mcp-try']);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /echo: cage-mcp-ping/);
  assert.ok(logLines().some(e => e.type === 'mcp' && e.action === 'call' && e.tool === 'echo' && e.allowed === true && e.ok));
});

test('(c) write to a ro mount fails, flipping it to rw live makes it succeed', { skip }, async () => {
  let r = await cage(['mount', share, '--name', 'share', '--ro']);
  assert.equal(r.code, 0, r.err);
  const flipMe = path.join(paths.workspace, 'flip-me'), flipped = path.join(paths.workspace, 'flipped');
  script([['^mount-test', 'bash', { command:
    'echo one > /mnt/share/a.txt; echo "first=$?"; touch /workspace/flip-me; ' +
    'i=0; while [ ! -e /workspace/flipped ] && [ $i -lt 300 ]; do sleep 0.1; i=$((i+1)); done; ' +
    'echo two > /mnt/share/b.txt; echo "second=$?"' }]]);
  const run = pi(['-p', 'mount-test'], { wait: false });
  await until(() => fs.existsSync(flipMe), 30000, 'first write attempt');
  r = await cage(['mount', '--name', 'share', '--rw']);   // same sandbox, still running
  assert.equal(r.code, 0, r.err);
  await host.mounts.sync();
  fs.writeFileSync(flipped, '');
  r = await run.done;
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /Read-only file system/);
  assert.match(r.out, /first=[1-9]/);
  assert.match(r.out, /second=0/);
  assert.ok(!fs.existsSync(path.join(share, 'a.txt')));
  assert.equal(fs.readFileSync(path.join(share, 'b.txt'), 'utf8'), 'two\n');
  fs.rmSync(flipMe); fs.rmSync(flipped);
});

test('(d) a second pi session with -c continues the earlier one; config is regenerated', { skip }, async () => {
  const sessions = () => fs.readdirSync(path.join(paths.piAgent, 'sessions'), { recursive: true }).filter(f => f.endsWith('.jsonl'));
  // First session: the agent also tampers with its own MCP config.
  script([['^tamper', 'bash', { command: 'echo \'{"mcpServers":{}}\' > /cage/pi-agent/mcp.json; echo pineapple-done' }]]);
  let r = await pi(['-p', 'tamper pineapple']);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /pineapple-done/);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(paths.piAgent, 'mcp.json'), 'utf8')).mcpServers, {});
  const before = sessions();

  r = await pi(['-c', '-p', 'second message kiwi']);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /Got it: "second message kiwi"/);
  const after = sessions();
  assert.deepEqual(after.sort(), before.sort(), '-c must not start a new session file');
  const latest = after.map(f => path.join(paths.piAgent, 'sessions', f)).sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0];
  const txt = fs.readFileSync(latest, 'utf8');
  assert.match(txt, /tamper pineapple/);
  assert.match(txt, /second message kiwi/);
  // cage run rewrote the config the agent had emptied.
  assert.ok(JSON.parse(fs.readFileSync(path.join(paths.piAgent, 'mcp.json'), 'utf8')).mcpServers.cage);
});
