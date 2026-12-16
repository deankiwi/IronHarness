import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createDockerAccess, createKubeAccess, dockerFiles, dockerRefusal, kubeFiles, kubeRefusal } from '../src/cluster.js';
import { homePaths } from '../src/home.js';
import { createPolicy } from '../src/policy.js';
import { create } from '../src/proxy.js';

test('docker: only reads on the allowlist pass', () => {
  for (const [m, u] of [['GET', '/_ping'], ['HEAD', '/_ping'], ['GET', '/v1.54/containers/json?all=1'], ['GET', '/v1.54/containers/abc/json'],
    ['GET', '/containers/abc/logs?tail=50'], ['GET', '/v1.54/images/public.ecr.aws/supabase/postgres:17/json'], ['GET', '/networks'], ['GET', '/volumes/pgdata']]) {
    assert.equal(dockerRefusal(m, u), null, `${m} ${u}`);
  }
  for (const [m, u, h] of [['POST', '/v1.54/containers/create'], ['DELETE', '/containers/abc'], ['POST', '/containers/abc/exec'],
    ['GET', '/containers/abc/archive?path=/'], ['GET', '/containers/abc/export'], ['GET', '/images/get'], ['GET', '/containers/abc/attach/ws', { upgrade: 'websocket' }],
    ['GET', '/containers/../exec/x/json'], ['PUT', '/containers/abc/archive']]) {
    assert.ok(dockerRefusal(m, u, h), `${m} ${u} should be refused`);
  }
});

test('kubernetes: reads pass, except Secrets, exec, attach, port-forward and proxy', () => {
  for (const u of ['/api', '/apis', '/api/v1/namespaces/default/pods', '/api/v1/pods?watch=1', '/apis/apps/v1/namespaces/x/deployments/web',
    '/api/v1/namespaces/x/pods/web-1/log?container=app', '/api/v1/namespaces/x/configmaps', '/api/v1/events']) {
    assert.equal(kubeRefusal('GET', u), null, u);
  }
  for (const [m, u, h] of [['GET', '/api/v1/namespaces/x/secrets'], ['GET', '/api/v1/secrets?watch=1'], ['GET', '/api/v1/namespaces/x/secrets/db'],
    ['GET', '/api/v1/namespaces/x/%73ecrets'], ['GET', '/api/v1/namespaces/x/pods/p/exec?command=sh', { upgrade: 'SPDY/3.1' }],
    ['GET', '/api/v1/namespaces/x/pods/p/exec?command=sh'], ['GET', '/api/v1/namespaces/x/pods/p/portforward'], ['GET', '/api/v1/namespaces/x/services/s/proxy/'],
    ['GET', '/api/v1/nodes/n/proxy/logs'], ['POST', '/api/v1/namespaces/x/pods'], ['DELETE', '/api/v1/namespaces/x/pods/p'], ['PATCH', '/apis/apps/v1/namespaces/x/deployments/web'],
    ['POST', '/apis/authorization.k8s.io/v1/selfsubjectaccessreviews']]) {
    assert.ok(kubeRefusal(m, u, h), `${m} ${u} should be refused`);
  }
});

/** A stand-in for the Docker daemon on a unix socket, recording what reaches it. */
async function fakeDaemon(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ih-dock-'));
  const socketPath = path.join(dir, 'docker.sock');
  const seen = [];
  const server = http.createServer((req, res) => { seen.push({ method: req.method, url: req.url, headers: req.headers }); res.end('[{"Names":["/db"]}]'); });
  await new Promise(r => server.listen(socketPath, r));
  t.after(() => { server.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return { socketPath, seen };
}

const call = (port, { method = 'GET', url, headers = {} }) => new Promise((resolve, reject) => {
  const req = http.request({ host: '127.0.0.1', port, method, path: url, headers }, res => {
    let body = ''; res.on('data', d => body += d); res.on('end', () => resolve({ status: res.statusCode, body }));
  });
  req.on('error', reject);
  req.end();
});

test('docker filter: needs the token, passes reads, refuses changes, never forwards the token', async t => {
  const daemon = await fakeDaemon(t);
  const log = [];
  const access = await createDockerAccess({ endpoint: { socketPath: daemon.socketPath }, onRequest: r => log.push(r) });
  t.after(() => access.stop());
  const tok = { 'x-ironharness-token': access.token };
  assert.equal((await call(access.port, { url: '/v1.54/containers/json' })).status, 401);
  assert.equal((await call(access.port, { url: '/v1.54/containers/json', headers: { 'x-ironharness-token': 'nope' } })).status, 401);
  const ok = await call(access.port, { url: '/v1.54/containers/json', headers: tok });
  assert.equal(ok.status, 200);
  assert.match(ok.body, /db/);
  const no = await call(access.port, { method: 'POST', url: '/v1.54/containers/create', headers: tok });
  assert.equal(no.status, 403);
  assert.match(JSON.parse(no.body).message, /read-only/);
  assert.deepEqual(daemon.seen.map(s => `${s.method} ${s.url}`), ['GET /v1.54/containers/json']);
  assert.equal(daemon.seen[0].headers['x-ironharness-token'], undefined);
  assert.ok(log.some(l => l.refused) && log.some(l => !l.refused));
});

test('docker filter: a connection upgrade is refused before it reaches Docker', async t => {
  const daemon = await fakeDaemon(t);
  const access = await createDockerAccess({ endpoint: { socketPath: daemon.socketPath } });
  t.after(() => access.stop());
  const reply = await new Promise(resolve => {
    const s = net.connect(access.port, '127.0.0.1', () => s.write(`GET /containers/x/attach/ws HTTP/1.1\r\nHost: x\r\nX-IronHarness-Token: ${access.token}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`));
    let out = ''; s.on('data', d => out += d); s.on('close', () => resolve(out));
  });
  assert.match(reply, /403/);
  assert.equal(daemon.seen.length, 0);
});

test('kubernetes filter: routes each context to its own kubectl proxy, started once, and refuses Secrets', async t => {
  const upstream = http.createServer((req, res) => res.end(`upstream saw ${req.url}`));
  await new Promise(r => upstream.listen(0, '127.0.0.1', r));
  const started = [];
  const access = await createKubeAccess({
    contexts: [{ name: 'dev' }, { name: 'arn:aws:eks:eu-west-1:1:cluster/prod', namespace: 'web' }],
    startProxy: async ctx => { started.push(ctx); return { port: upstream.address().port, stop: async () => {} }; },
  });
  t.after(async () => { await access.stop(); upstream.close(); });
  const auth = {};
  const k = u => `/${access.token}${u}`;
  assert.equal((await call(access.port, { url: '/k/0/api/v1/pods' })).status, 401);
  assert.equal((await call(access.port, { url: `/${'0'.repeat(48)}/k/0/api/v1/pods` })).status, 401);
  assert.equal((await call(access.port, { url: k('/k/1/api/v1/namespaces/web/pods?limit=5'), headers: auth })).body, 'upstream saw /api/v1/namespaces/web/pods?limit=5');
  await call(access.port, { url: k('/k/1/api'), headers: auth });
  assert.deepEqual(started, ['arn:aws:eks:eu-west-1:1:cluster/prod']);
  const secret = await call(access.port, { url: k('/k/0/api/v1/namespaces/x/secrets'), headers: auth });
  assert.equal(secret.status, 403);
  assert.equal(JSON.parse(secret.body).kind, 'Status');
  assert.equal((await call(access.port, { method: 'DELETE', url: k('/k/0/api/v1/namespaces/x/pods/p'), headers: auth })).status, 403);
  assert.equal((await call(access.port, { url: k('/k/7/api'), headers: auth })).status, 404);
  assert.equal((await call(access.port, { url: k('/api/v1/pods'), headers: auth })).status, 403);
});

test('config files for the sandbox: a docker context and a kubeconfig with the same context names', () => {
  const d = dockerFiles(5555, 'tok');
  // The folder name is the SHA-256 of the context name, as docker writes it.
  assert.ok(d['.docker/contexts/meta/64572bfebf76808bbfad6948bb97fa7f9a808017b8448ed45c6fadffcf2ee275/meta.json'].includes('tcp://localhost:5555'));
  assert.equal(JSON.parse(d['.docker/config.json']).HttpHeaders['X-IronHarness-Token'], 'tok');
  const k = JSON.parse(kubeFiles(6666, 'tok', [{ name: 'a' }, { name: 'b', namespace: 'web' }], 'b')['.kube/config']);
  assert.equal(k['current-context'], 'b');
  assert.deepEqual(k.clusters.map(c => c.cluster.server), ['http://localhost:6666/tok/k/0', 'http://localhost:6666/tok/k/1']);
  assert.equal(k.contexts[1].context.namespace, 'web');
  assert.equal(JSON.parse(kubeFiles(1, 't', [{ name: 'a' }], 'not-allowed')['.kube/config'])['current-context'], 'a');
});

test('proxy: an approved filter port is reachable even with your Mac off, until it is closed', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ih-svc-'));
  const service = http.createServer((q, r) => r.end('filter'));
  await new Promise(r => service.listen(0, '127.0.0.1', r));
  const port = service.address().port;
  const proxy = create({ store: createPolicy(homePaths(dir)), auth: 'tok', settings: { mac: 'off' } });
  await proxy.start();
  t.after(async () => { await proxy.stop(); service.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const get = () => new Promise((resolve, reject) => http.get({ host: '127.0.0.1', port: proxy.port, path: `http://host.docker.internal:${port}/`,
    headers: { 'proxy-authorization': 'Basic ' + Buffer.from('ih:tok').toString('base64') } }, res => {
    let b = ''; res.on('data', d => b += d); res.on('end', () => resolve(res.statusCode === 200 ? b : res.headers['x-ih-reason']));
  }).on('error', reject));
  assert.equal(await get(), 'mac-off');
  proxy.service(port, true);
  assert.equal(await get(), 'filter');
  assert.deepEqual(proxy.servicePorts(), [port]);
  assert.deepEqual(proxy.openPorts(), [], 'not listed as a Mac port the user opened');
  proxy.service(port, false);
  assert.equal(await get(), 'mac-off');
});

test('docker filter: a refused exec says how to reach the service instead', async t => {
  const daemon = await fakeDaemon(t);
  const access = await createDockerAccess({ endpoint: { socketPath: daemon.socketPath } });
  t.after(() => access.stop());
  const tok = { 'x-ironharness-token': access.token };
  const exec = JSON.parse((await call(access.port, { method: 'POST', url: '/v1.54/containers/db/exec', headers: tok })).body).message;
  assert.match(exec, /docker port[\s\S]*ih-forward/);
  assert.match(JSON.parse((await call(access.port, { url: '/v1.54/containers/db/archive?path=/etc', headers: tok })).body).message, /docker logs/);
});
