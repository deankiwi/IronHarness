import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { homePaths } from '../src/home.js';
import { createPolicy } from '../src/policy.js';
import { create, hostMatches } from '../src/proxy.js';

async function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ih-proxy-'));
  const policy = createPolicy(homePaths(dir));
  const upstream = http.createServer((req, res) => res.end('hello'));
  await new Promise(r => upstream.listen(0, '127.0.0.1', r));
  const port = upstream.address().port;
  policy.update(p => { p.network.ports = [port]; });
  const proxy = create({ store: policy, auth: 'tok', pendingTimeoutMs: 300, lookup: async () => ['127.0.0.1'] });
  await proxy.start();
  t.after(async () => { await proxy.stop(); upstream.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const get = (host, token = 'tok') => new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: proxy.port, path: `http://${host}:${port}/`,
      headers: { 'proxy-authorization': 'Basic ' + Buffer.from(`ih:${token}`).toString('base64') } }, res => {
      let body = ''; res.on('data', d => body += d); res.on('end', () => resolve({ status: res.statusCode, reason: res.headers['x-ih-reason'], body }));
    }).on('error', reject);
  });
  return { policy, proxy, get };
}
// ".internal" names are local by nature, so the rebinding guard allows 127.0.0.1 for them.
const A = 'a.internal', B = 'b.internal';

test('nothing gets through without the session token', async t => {
  const { get } = await setup(t);
  assert.equal((await get(A, 'wrong')).status, 407);
});

test('a new site waits for you; session answers last, one-off refusals do not', async t => {
  const { proxy, get } = await setup(t);
  let asked = 0, answer = ['session', {}];
  proxy.on('pending', p => { asked++; proxy.decide(p.id, ...answer); });
  assert.equal((await get(A)).body, 'hello');
  assert.equal((await get(A)).body, 'hello');
  assert.equal(asked, 1);
  answer = ['deny', { once: true }];
  assert.equal((await get(B)).reason, 'user-deny');
  assert.equal((await get(B)).reason, 'user-deny');
  assert.equal(asked, 3);
  answer = ['deny', {}];
  await get(B); await get(B);
  assert.equal(asked, 4, 'a "No" is remembered for the session');
});

test('unanswered requests are refused with instructions not to work around it', async t => {
  const { get } = await setup(t);
  const r = await get(A);
  assert.equal(r.status, 403);
  assert.equal(r.reason, 'pending-timeout');
  assert.match(r.body, /Do not try to get around it/);
});

test('deny list and the network switch win over everything', async t => {
  const { policy, get } = await setup(t);
  policy.update(p => { p.network.allow = [A, 'pastebin.com']; });
  assert.equal((await get(A)).body, 'hello');
  assert.equal((await get('pastebin.com')).reason, 'deny-list');
  policy.update(p => { p.network.enabled = false; });
  assert.equal((await get(A)).reason, 'network-off');
});

test('wildcards match subdomains only', () => {
  assert.ok(hostMatches('*.example.com', 'a.example.com'));
  assert.ok(!hostMatches('*.example.com', 'example.com'));
  assert.ok(!hostMatches('*.example.com', 'badexample.com'));
});
