import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { homePaths } from '../src/home.js';
import { createPolicy } from '../src/policy.js';
import { create, hostMatches, isMacName, saveRule } from '../src/proxy.js';

// ".internal" names are local by nature, so they may resolve to a LAN address. TEST-NET addresses
// never answer, so "allowed" shows up as an upstream failure rather than a refusal.
const A = 'a.internal', B = 'b.internal';

async function setup(t, settings = {}, { lookup } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ih-proxy-'));
  const policy = createPolicy(homePaths(dir));
  const local = http.createServer((req, res) => res.end(`hello ${req.headers.host}`));
  await new Promise(r => local.listen(0, '127.0.0.1', r));
  const port = local.address().port;
  const proxies = [];
  const agent = async (s = settings) => {
    const proxy = create({ store: createPolicy(homePaths(dir)), auth: 'tok', settings: s, pendingTimeoutMs: 300, watchMs: 50,
      lookup: lookup || (async () => ['10.255.255.1']) });
    await proxy.start();
    proxies.push(proxy);
    // The reason a request was refused, or 'ok' (reached the local service) / 'allowed' (left for the internet).
    proxy.try = (url, token = 'tok', headers = {}) => new Promise((resolve, reject) => {
      const req = http.get({ host: '127.0.0.1', port: proxy.port, path: url,
        headers: { 'proxy-authorization': 'Basic ' + Buffer.from(`ih:${token}`).toString('base64'), ...headers } }, res => {
        let body = ''; res.on('data', d => body += d);
        res.on('end', () => resolve(res.statusCode === 200 ? body : res.headers['x-ih-reason'] || String(res.statusCode)));
      });
      req.on('error', reject);
      req.setTimeout(150, () => { if (!proxy.listPending().length) { resolve('allowed'); req.destroy(); } else req.setTimeout(1000); });
    });
    return proxy;
  };
  t.after(async () => { for (const p of proxies) await p.stop(); local.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const mac = `http://host.docker.internal:${port}/`;
  return { policy, agent, port, mac };
}
const site = h => `http://${h}/`;
const answer = (proxy, ...how) => { const seen = []; proxy.on('pending', p => { seen.push(p.mac ? `mac:${p.port}` : p.host); proxy.decide(p.id, ...how); }); return seen; };

test('nothing gets through without the session token', async t => {
  const { agent } = await setup(t);
  assert.equal(await (await agent()).try(site(A), 'wrong'), 'proxy-auth');
});

test('ask: a new site waits for you; session answers last, one-off refusals do not', async t => {
  const { agent } = await setup(t);
  const proxy = await agent();
  let how = ['session'];
  const asked = [];
  proxy.on('pending', p => { asked.push(p.host); proxy.decide(p.id, ...how); });
  assert.equal(await proxy.try(site(A)), 'allowed');
  assert.equal(await proxy.try(site(A)), 'allowed');
  assert.equal(asked.length, 1);
  how = ['deny', { once: true }];
  assert.equal(await proxy.try(site(B)), 'user-deny');
  assert.equal(await proxy.try(site(B)), 'user-deny');
  assert.equal(asked.length, 3);
  how = ['deny'];
  await proxy.try(site(B)); await proxy.try(site(B));
  assert.equal(asked.length, 4, 'a "No" is remembered');
});

test('unanswered requests are refused', async t => {
  const { agent } = await setup(t);
  assert.equal(await (await agent()).try(site(A)), 'pending-timeout');
});

test('two agents keep their own rules', async t => {
  const { agent, policy, mac } = await setup(t);
  saveRule(policy, 'saved.internal', 'allow');
  const locked = await agent({ mode: 'locked', allow: [A] });
  const open = await agent({ mode: 'open', mac: 'all' });
  assert.equal(await locked.try(site(A)), 'allowed');
  assert.equal(await locked.try(site(B)), 'locked');
  assert.equal(await locked.try(site('saved.internal')), 'locked', 'a locked agent ignores saved sites');
  assert.equal(await locked.try(mac), 'mac-off');
  assert.equal(await open.try(site(B)), 'allowed');
  assert.match(await open.try(mac), /^hello localhost:/);
  open.set(B, 'block');
  assert.equal(await open.try(site(B)), 'user-deny');
  assert.equal(await locked.try(site(A)), 'allowed');
  open.setMode('off');
  assert.equal(await open.try(site(A)), 'network-off');
  assert.equal(await locked.try(site(A)), 'allowed');
});

test('your Mac: ask per port, all, off; every way of naming it counts', async t => {
  const { agent, mac, port } = await setup(t);
  const asking = await agent({ mode: 'off' });
  const seen = answer(asking, 'session');
  assert.match(await asking.try(mac), /^hello/, 'works even with the internet off');
  assert.match(await asking.try(`http://localhost:${port}/`), /^hello/);
  assert.deepEqual(seen, [`mac:${port}`], 'one question per port');
  const off = await agent({ mode: 'open', mac: 'off' });
  const names = ['localhost', '127.0.0.1', '127.1.2.3', '[::1]', '0.0.0.0', '[::ffff:127.0.0.1]', 'host.docker.internal', os.hostname()];
  for (const n of names) assert.equal(await off.try(`http://${n}:${port}/`), 'mac-off', n);
  assert.ok(isMacName('LOCALHOST.') && !isMacName('localhost.example.com'));
});

test('a public name that points at your computer is refused, even when open', async t => {
  const { agent } = await setup(t, {}, { lookup: async () => ['127.0.0.1'] });
  const open = await agent({ mode: 'open', mac: 'off' });
  assert.equal(await open.try(site('evil.example.com')), 'rebind');
  assert.equal(await open.try(site(A)), 'rebind');
});

test('internal sites listed under network.lan may resolve to the LAN, never to your computer', async t => {
  let addr = '10.255.255.1';
  const { agent, policy } = await setup(t, {}, { lookup: async () => [addr] });
  const open = await agent({ mode: 'open', mac: 'off' });
  assert.equal(await open.try(site('wiki.corp.example.com')), 'pending-timeout', 'asked, even when open');
  policy.update(p => { p.network.lan = ['*.corp.example.com']; });
  assert.equal(await open.try(site('wiki.corp.example.com')), 'allowed');
  assert.equal(await open.try(site('corp.example.com')), 'pending-timeout', 'the pattern covers subdomains only');
  addr = '127.0.0.1';
  assert.equal(await open.try(site('wiki.corp.example.com')), 'rebind');
  addr = '169.254.169.254';
  assert.equal(await open.try(site('wiki.corp.example.com')), 'rebind', 'nor to where cloud machines keep logins');
  const locked = await agent({ mode: 'locked', mac: 'off' });
  addr = '10.255.255.1';
  assert.equal(await locked.try(site('wiki.corp.example.com')), 'locked', 'listing it does not allow it');
  const given = await agent({ mode: 'locked', mac: 'off', allow: ['intranet.example.com'] });
  assert.equal(await given.try(site('intranet.example.com')), 'rebind', 'locked never asks');
});

test('a site on your private network is its own question, and "always" saves it', async t => {
  const { agent, policy } = await setup(t);
  const host = 'confluence.example.com', proxy = await agent();
  const asked = [];
  proxy.on('pending', p => { asked.push(p.lan || p.host); proxy.decide(p.id, 'allow'); });
  assert.equal(await proxy.try(site(host)), 'allowed');
  assert.deepEqual(asked, [host, '10.255.255.1']);
  assert.deepEqual(policy.get().network.lan, [host]);
  proxy.removeAllListeners('pending');
  const next = await agent(), again = answer(next, 'deny');
  assert.equal(await next.try(site(host)), 'allowed', 'not asked again');
  assert.deepEqual(again, []);
  saveRule(policy, host, null);
  assert.deepEqual(policy.get().network.lan, [], 'removing the site forgets both answers');
});

test('saved changes from elsewhere apply to running agents and cut open connections', async t => {
  const { agent, policy, port } = await setup(t);
  const proxy = await agent({ mac: 'ask' });
  saveRule(policy, `mac:${port}`, 'allow');
  const sock = net.connect(proxy.port, '127.0.0.1');
  t.after(() => sock.destroy());
  const connected = new Promise(r => sock.once('data', r));
  sock.write(`CONNECT localhost:${port} HTTP/1.1\r\nProxy-Authorization: Basic ${Buffer.from('ih:tok').toString('base64')}\r\n\r\n`);
  assert.match((await connected).toString(), /200/);
  const closed = new Promise(r => sock.once('close', () => r('cut')));
  saveRule(policy, `mac:${port}`, null); // as `ih remove` in another terminal would
  assert.equal(await Promise.race([closed, new Promise(r => setTimeout(() => r('still open'), 2000))]), 'cut');
});

test('deny list wins over every mode', async t => {
  const { agent } = await setup(t);
  assert.equal(await (await agent({ mode: 'open' })).try(site('pastebin.com')), 'deny-list');
});

test('nothing is looked up until you have said yes', async t => {
  let looked = 0;
  const { agent } = await setup(t, {}, { lookup: async () => { looked++; return ['10.255.255.1']; } });
  await (await agent()).try(site('secret-data.example.com'));
  assert.equal(looked, 0);
});

test('on plain HTTP the Host header is the approved name, and long addresses count as upload', async t => {
  const { agent, policy } = await setup(t);
  policy.update(p => { p.network.upload_kb = 4; });
  const proxy = await agent({ mode: 'open' });
  assert.equal(await proxy.try(`${site(A)}?x`), 'allowed');
  assert.equal(await proxy.try(`${site(A)}?${'x'.repeat(8000)}`), 'upload-budget');
});

test('wildcards match subdomains only', () => {
  assert.ok(hostMatches('*.example.com', 'a.example.com'));
  assert.ok(!hostMatches('*.example.com', 'example.com'));
  assert.ok(!hostMatches('*.example.com', 'badexample.com'));
});

test('your own network address counts as your computer however it is written', () => {
  const own = Object.values(os.networkInterfaces()).flat().find(i => i.family === 'IPv4' && !i.internal)?.address;
  if (!own) return;
  const hex = own.split('.').map(n => Number(n).toString(16).padStart(2, '0')).join('').replace(/^(.{4})/, '$1:');
  for (const spelling of [own, `::ffff:${own}`, `::ffff:${hex}`, `0:0:0:0:0:ffff:${hex}`]) assert.ok(isMacName(spelling), spelling);
});

test('a Mac port that leads back into the sandbox is never reachable from it', async t => {
  const { agent, mac, port } = await setup(t);
  const open = await agent({ mode: 'open', mac: 'all', ports: [port] });
  assert.deepEqual(open.openPorts(), [port]);
  open.setServed([port]);
  assert.equal(await open.try(mac), 'served');
  assert.deepEqual(open.openPorts(), []);
  open.setServed([]);
  assert.match(await open.try(mac), /^hello localhost:/);
});

test('after sensitive data comes in, only sites already allowed pass, even with the internet open', async t => {
  const { agent, policy, mac } = await setup(t);
  saveRule(policy, 'saved.internal', 'allow');
  const open = await agent({ mode: 'open', mac: 'all', allow: [A] });
  assert.equal(await open.try(site(B)), 'allowed');
  open.guard('gitlab');
  assert.equal(open.state().guarded, 'gitlab');
  assert.equal(await open.try(site(A)), 'allowed', 'given to this agent');
  assert.equal(await open.try(site('saved.internal')), 'allowed', 'saved for every agent');
  assert.equal(await open.try(site(B)), 'pending-timeout', 'anything new asks');
  assert.match(await open.try(mac), /^hello localhost:/, 'your Mac is not the internet');
  const seen = answer(open, 'session');
  assert.equal(await open.try(site(B)), 'allowed', 'yes still works');
  assert.deepEqual(seen, [B]);
  open.guard(null);
  assert.equal(await open.try(site('new.internal')), 'allowed', 'cleared again');
  const locked = await agent({ mode: 'locked', allow: [A] });
  locked.guard('gitlab');
  assert.equal(await locked.try(site('saved.internal')), 'locked', 'locked stays locked');
});
