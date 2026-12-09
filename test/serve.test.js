import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import net from 'node:net';
import { serve, PIPE } from '../src/serve.js';

// The same script the sandbox runs, run here: "inside" is this machine's own loopback.
const open = port => () => spawn(process.execPath, ['-e', PIPE, String(port)], { stdio: ['pipe', 'pipe', 'ignore'] });
const freePort = () => new Promise(r => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
const get = (port, path = '/') => new Promise((resolve, reject) => {
  http.get({ host: 'localhost', port, path, agent: false }, res => {
    let body = ''; res.on('data', d => body += d); res.on('end', () => resolve({ status: res.statusCode, body }));
  }).on('error', reject);
});

test('a server listening only on 127.0.0.1 inside is reachable from another port', async t => {
  const app = http.createServer((req, res) => res.end(`app ${req.url}`));
  await new Promise(r => app.listen(0, '127.0.0.1', r));
  const port = app.address().port;
  const s = await serve({ port, macPort: await freePort(), open: open(port) });
  t.after(() => { s.close(); app.close(); });
  assert.deepEqual(await get(s.macPort, '/hello'), { status: 200, body: 'app /hello' });
  // Several at once, as a browser does.
  const all = await Promise.all([1, 2, 3, 4, 5, 6].map(i => get(s.macPort, `/${i}`)));
  assert.deepEqual(all.map(r => r.body), [1, 2, 3, 4, 5, 6].map(i => `app /${i}`));
});

test('says so when nothing listens inside, or the sandbox is not running', async t => {
  const port = await freePort();
  const s = await serve({ port, macPort: await freePort(), open: open(port) });
  const down = await serve({ port, macPort: await freePort(), open: () => null });
  t.after(() => { s.close(); down.close(); });
  const r = await get(s.macPort);
  assert.equal(r.status, 502);
  assert.match(r.body, new RegExp(`Nothing is listening on port ${port}`));
  assert.equal((await get(down.macPort)).status, 503);
});

test('a port already taken on the Mac is refused, and closing frees it', async t => {
  const macPort = await freePort();
  const a = await serve({ port: 1, macPort, open: () => null });
  await assert.rejects(serve({ port: 1, macPort, open: () => null }), { code: 'EADDRINUSE' });
  a.close();
  await new Promise(r => setTimeout(r, 50));
  const b = await serve({ port: 1, macPort, open: () => null });
  b.close();
});
