import { test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import { createStore, cagePaths } from '../src/core/store.js';
import { create as createProxy, hostMatches, isPrivateIP } from '../src/proxy/index.js';

let home, paths, store, proxy, echo, echoPort, fakeDns;

// Echo TCP server: replies "echo:<data>".
before(async () => {
  echo = net.createServer(s => { s.on('data', d => s.write('echo:' + d)); s.on('error', () => {}); });
  await new Promise(r => echo.listen(0, '127.0.0.1', r));
  echoPort = echo.address().port;
});
after(() => echo.close());

beforeEach(async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-cage-proxy-'));
  process.env.PI_CAGE_HOME = home;
  paths = cagePaths(home);
  store = createStore(paths);
  store.update(p => { p.network.lan_default = false; p.network.ports = [80, 443, echoPort]; });
  fakeDns = {};
  proxy = createProxy({ store, paths, pendingTimeoutMs: 1500,
    lookup: async h => fakeDns[h] || (h === 'localhost' ? ['127.0.0.1'] : Promise.reject(new Error('nx'))) });
  await proxy.start();
});
afterEach(async () => { await proxy.stop(); fs.rmSync(home, { recursive: true, force: true }); });

// Send CONNECT, resolve with { status, sock }.
function connect(target) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(paths.proxySock);
    let buf = '';
    sock.on('error', reject);
    sock.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`);
    const onData = d => {
      buf += d;
      const i = buf.indexOf('\r\n\r\n');
      if (i < 0) return;
      sock.off('data', onData);
      resolve({ status: Number(buf.split(' ')[1]), head: buf.slice(0, i), sock });
    };
    sock.on('data', onData);
    sock.on('close', () => { if (!buf.includes('\r\n\r\n')) reject(new Error('closed')); });
  });
}
const roundtrip = (sock, msg) => new Promise(r => { sock.once('data', d => r(String(d))); sock.write(msg); });

test('helpers', () => {
  assert.ok(hostMatches('*.example.com', 'a.b.example.com'));
  assert.ok(!hostMatches('*.example.com', 'example.com'));
  assert.ok(hostMatches('GitHub.com.', 'github.com'));
  assert.ok(isPrivateIP('192.168.1.5') && isPrivateIP('::1') && isPrivateIP('::ffff:10.0.0.1'));
  assert.ok(!isPrivateIP('8.8.8.8'));
});

test('allow list -> tunnel works, decision logged', async () => {
  store.update(p => p.network.allow.push('localhost'));
  const { status, sock } = await connect(`localhost:${echoPort}`);
  assert.equal(status, 200);
  assert.equal(await roundtrip(sock, 'hi'), 'echo:hi');
  sock.destroy();
  const log = fs.readFileSync(paths.log, 'utf8');
  assert.match(log, /"decision":"allow","reason":"allow-list"/);
});

test('deny list -> 403', async () => {
  store.update(p => { p.network.allow.push('localhost'); p.network.deny.push('localhost'); });
  const { status, head } = await connect(`localhost:${echoPort}`);
  assert.equal(status, 403);
  assert.match(head, /deny-list/);
});

test('port outside policy -> 403', async () => {
  store.update(p => p.network.allow.push('localhost'));
  const { status } = await connect('localhost:22');
  assert.equal(status, 403);
});

test('unknown -> pending -> approve -> success', async () => {
  const seen = new Promise(r => proxy.once('pending', r));
  const req = connect(`localhost:${echoPort}`);
  const p = await seen;
  assert.equal(p.host, 'localhost');
  assert.deepEqual(proxy.listPending().map(x => x.id), [p.id]);
  assert.ok(proxy.decide(p.id, 'allow'));
  const { status, sock } = await req;
  assert.equal(status, 200);
  assert.equal(await roundtrip(sock, 'x'), 'echo:x');
  sock.destroy();
  assert.ok(store.get().network.allow.includes('localhost'));
  assert.equal(proxy.listPending().length, 0);
});

test('pending coalesces per host; deny rejects without listing', async () => {
  let n = 0; proxy.on('pending', () => n++);
  const seen = new Promise(r => proxy.once('pending', r));
  const a = connect(`localhost:${echoPort}`), b = connect(`localhost:${echoPort}`);
  const p = await seen;
  await new Promise(r => setTimeout(r, 50));
  assert.equal(n, 1);
  proxy.decide(p.id, 'deny');
  assert.equal((await a).status, 403);
  assert.equal((await b).status, 403);
  assert.deepEqual(store.get().network.deny, []);
});

test('pending times out with 403 + X-Cage-Pending', async () => {
  const { status, head } = await connect(`localhost:${echoPort}`);
  assert.equal(status, 403);
  assert.match(head, /X-Cage-Pending:/);
});

test('temp allow works, then expires', async () => {
  store.update(p => p.network.temp.push({ host: 'localhost', expires: Date.now() + 300 }));
  const ok = await connect(`localhost:${echoPort}`);
  assert.equal(ok.status, 200); ok.sock.destroy();
  await new Promise(r => setTimeout(r, 400));
  const seen = new Promise(r => proxy.once('pending', r));
  const req = connect(`localhost:${echoPort}`);
  const p = await seen;
  proxy.decide(p.id, 'allow-temp', { minutes: 5 });
  const r2 = await req;
  assert.equal(r2.status, 200); r2.sock.destroy();
  const t = store.get().network.temp.find(t => t.host === 'localhost');
  assert.ok(t.expires > Date.now() + 4 * 60_000);
});

test('network off kills open tunnel and refuses new ones', async () => {
  store.update(p => p.network.allow.push('localhost'));
  const { status, sock } = await connect(`localhost:${echoPort}`);
  assert.equal(status, 200);
  const closed = new Promise(r => sock.once('close', r));
  store.update(p => { p.network.enabled = false; });
  await closed;
  assert.equal(proxy.tunnelCount(), 0);
  assert.equal((await connect(`localhost:${echoPort}`)).status, 403);
});

test('removing host from allow list kills its tunnel', async () => {
  store.update(p => p.network.allow.push('localhost'));
  const { sock } = await connect(`localhost:${echoPort}`);
  const closed = new Promise(r => sock.once('close', r));
  store.update(p => { p.network.allow = []; });
  await closed;
});

test('LAN default allows private IPs; rebinding guard when off', async () => {
  fakeDns['evil.example.com'] = ['127.0.0.1'];
  store.update(p => p.network.allow.push('evil.example.com'));
  const r1 = await connect(`evil.example.com:${echoPort}`);
  assert.equal(r1.status, 403);
  assert.match(r1.head, /rebind/);
  store.update(p => { p.network.lan_default = true; p.network.allow = []; });
  const r2 = await connect(`127.0.0.1:${echoPort}`);
  assert.equal(r2.status, 200); r2.sock.destroy();
});

test('internal routing via CONNECT and absolute URI', async () => {
  const stub = http.createServer((req, res) => res.end(`stub ${req.headers.host} ${req.url}`));
  await new Promise(r => stub.listen(paths.mcpSock, r));
  store.update(p => { p.network.enabled = false; }); // internal still works
  try {
    const { status, sock } = await connect('mcp.cage.internal:80');
    assert.equal(status, 200);
    const body = await roundtrip(sock, 'GET /mcp HTTP/1.1\r\nHost: mcp.cage.internal\r\nConnection: close\r\n\r\n');
    assert.match(body, /stub mcp.cage.internal \/mcp/);
    sock.destroy();

    const res = await new Promise((resolve, reject) => {
      http.get({ socketPath: paths.proxySock, path: 'http://mcp.cage.internal/x?y=1', headers: { host: 'mcp.cage.internal' } }, r => {
        let b = ''; r.on('data', d => b += d); r.on('end', () => resolve({ status: r.statusCode, b }));
      }).on('error', reject);
    });
    assert.equal(res.status, 200);
    assert.equal(res.b, 'stub mcp.cage.internal /x?y=1');
    assert.equal((await connect('other.cage.internal:80')).status, 403);
  } finally { stub.close(); }
});

test('absolute-URI plain HTTP to allowed host', async () => {
  const up = http.createServer((req, res) => res.end('up ' + req.url));
  await new Promise(r => up.listen(0, '127.0.0.1', r));
  const port = up.address().port;
  store.update(p => { p.network.allow.push('localhost'); p.network.ports.push(port); });
  try {
    const b = await new Promise((resolve, reject) => http.get({ socketPath: paths.proxySock, path: `http://localhost:${port}/a`, headers: { host: `localhost:${port}` } },
      r => { let b = ''; r.on('data', d => b += d); r.on('end', () => resolve(b)); }).on('error', reject));
    assert.equal(b, 'up /a');
  } finally { up.close(); }
});

test('socket is chmod 600', () => {
  assert.equal(fs.statSync(paths.proxySock).mode & 0o777, 0o600);
});
