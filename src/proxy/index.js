// Host-side egress proxy on run/egress/proxy.sock: CONNECT + absolute-URI HTTP,
// host-side DNS, policy decisions, pending approvals, internal routing.
import { EventEmitter } from 'node:events';
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import dns from 'node:dns/promises';
import crypto from 'node:crypto';

const INTERNAL = { 'mcp.cage.internal': 'mcpSock', 'model.cage.internal': 'modelSock' };
const PENDING_MS = 60_000;

// Private / loopback / link-local ranges counted as "LAN".
const LAN = new net.BlockList();
for (const [a, p] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.168.0.0', 16]]) LAN.addSubnet(a, p, 'ipv4');
for (const [a, p] of [['::1', 128], ['::', 128], ['fc00::', 7], ['fe80::', 10]]) LAN.addSubnet(a, p, 'ipv6');

export function isPrivateIP(ip) {
  const fam = net.isIP(ip);
  if (!fam) return false;
  const m = fam === 6 && /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (m) return LAN.check(m[1], 'ipv4');
  return LAN.check(ip, fam === 4 ? 'ipv4' : 'ipv6');
}

export function normHost(h) {
  h = String(h || '').trim().toLowerCase().replace(/\.$/, '');
  if (h.startsWith('[') && h.endsWith(']')) h = h.slice(1, -1);
  return h;
}

// Exact host, or "*.example.com" for any subdomain (not the apex).
export function hostMatches(pattern, host) {
  pattern = normHost(pattern); host = normHost(host);
  if (pattern.startsWith('*.')) return host.endsWith(pattern.slice(1)) && host.length > pattern.length - 1;
  return pattern === host;
}
const anyMatch = (list, host) => (list || []).some(p => hostMatches(p, host));
const tempMatch = (temp, host, now = Date.now()) => (temp || []).some(t => t.expires > now && hostMatches(t.host, host));

// Names that are local by nature, so resolving to a private IP is expected.
const isLocalName = h => net.isIP(h) || !h.includes('.') || /\.(local|lan|home\.arpa|internal|localdomain)$/.test(h);

function splitHostPort(s, defPort) {
  const m = /^\[([^\]]+)\](?::(\d+))?$/.exec(s) || /^([^:]+)(?::(\d+))?$/.exec(s);
  if (!m) return null;
  const port = m[2] ? Number(m[2]) : defPort;
  if (!port || port < 1 || port > 65535) return null;
  return { host: normHost(m[1]), port };
}

export function create({ store, paths, pendingTimeoutMs = PENDING_MS, lookup } = {}) {
  paths = paths || store.paths;
  const ev = new EventEmitter();
  const resolve = lookup || (async host => (await dns.lookup(host, { all: true })).map(a => a.address));
  const pending = new Map();      // id -> { id, host, port, ts, waiters: Set, timer }
  const tunnels = new Set();      // { host, port, via, client, upstream }
  let server = null;

  const log = (e) => { try { store.log({ kind: 'net', ...e }); } catch {} };

  // Returns { action: 'allow'|'deny'|'pending', reason, internal?, addr? }
  async function evaluate(host, port) {
    if (INTERNAL[host]) return { action: 'allow', reason: 'internal', internal: paths[INTERNAL[host]] };
    if (host.endsWith('.cage.internal')) return { action: 'deny', reason: 'unknown-internal' };
    const p = store.get().network;
    if (!p.enabled) return { action: 'deny', reason: 'network-off' };
    if (!(p.ports || []).includes(port)) return { action: 'deny', reason: 'port' };
    if (anyMatch(p.deny, host)) return { action: 'deny', reason: 'deny-list' };
    let addrs;
    try { addrs = net.isIP(host) ? [host] : await resolve(host); }
    catch { return { action: 'deny', reason: 'dns-fail' }; }
    if (!addrs.length) return { action: 'deny', reason: 'dns-fail' };
    const anyPrivate = addrs.some(isPrivateIP), allPrivate = addrs.every(isPrivateIP);
    // DNS rebinding guard: a public-looking name pointing at the LAN.
    if (!p.lan_default && anyPrivate && !isLocalName(host)) return { action: 'deny', reason: 'rebind' };
    const addr = addrs[0];
    if (anyMatch(p.allow, host)) return { action: 'allow', reason: 'allow-list', via: 'allow', addr };
    if (tempMatch(p.temp, host)) return { action: 'allow', reason: 'temp', via: 'temp', addr };
    if (p.lan_default && allPrivate) return { action: 'allow', reason: 'lan', via: 'lan', addr };
    return { action: 'pending', addr };
  }

  // Resolve a decision, waiting for the user if needed. Returns final decision.
  async function decideFor(host, port, onWait) {
    const d = await evaluate(host, port);
    if (d.action !== 'pending') return d;
    return new Promise(res => {
      let entry = [...pending.values()].find(e => e.host === host);
      const waiter = { res, port };
      if (!entry) {
        entry = { id: crypto.randomUUID(), host, port, ts: Date.now(), waiters: new Set() };
        entry.timer = setTimeout(() => finish(entry, 'timeout'), pendingTimeoutMs);
        entry.timer.unref?.();
        pending.set(entry.id, entry);
        entry.waiters.add(waiter);
        log({ host, port, decision: 'pending', id: entry.id });
        ev.emit('pending', { id: entry.id, host, port, ts: entry.ts });
      } else entry.waiters.add(waiter);
      onWait?.(() => entry.waiters.delete(waiter));
    });
  }

  function finish(entry, decision) {
    if (!pending.delete(entry.id)) return;
    clearTimeout(entry.timer);
    ev.emit('resolved', { id: entry.id, host: entry.host, port: entry.port, decision });
    for (const w of entry.waiters) {
      if (decision === 'allow' || decision === 'allow-temp') {
        // Re-evaluate (store now updated) so ports/rebind checks still apply.
        evaluate(entry.host, w.port).then(d => w.res(d.action === 'pending' ? { action: 'deny', reason: 'pending' } : d),
          () => w.res({ action: 'deny', reason: 'error' }));
      } else w.res({ action: 'deny', reason: decision === 'timeout' ? 'pending-timeout' : decision === 'deny' ? 'user-deny' : decision, pendingId: entry.id });
    }
  }

  function decide(id, action, { minutes = 60, remember = false } = {}) {
    const entry = pending.get(id);
    if (!entry) return false;
    const host = entry.host;
    if (action === 'allow') {
      store.update(p => {
        if (!anyMatch(p.network.allow, host)) p.network.allow.push(host);
        p.network.deny = p.network.deny.filter(h => normHost(h) !== host);
      });
    } else if (action === 'allow-temp') {
      const expires = Date.now() + Math.max(1, Number(minutes) || 60) * 60_000;
      store.update(p => { p.network.temp = p.network.temp.filter(t => normHost(t.host) !== host); p.network.temp.push({ host, expires }); });
    } else if (action === 'deny') {
      if (remember) store.update(p => { if (!p.network.deny.includes(host)) p.network.deny.push(host); });
    } else throw new Error('bad action: ' + action);
    log({ host, port: entry.port, decision: 'user-' + action, id, ...(action === 'allow-temp' ? { minutes } : {}), ...(remember ? { remember } : {}) });
    finish(entry, action);
    return true;
  }

  const listPending = () => [...pending.values()].map(({ id, host, port, ts }) => ({ id, host, port, ts }));

  // ---- connections ----
  function connectUpstream(d, host, port) {
    return d.internal ? net.connect(d.internal) : net.connect({ host: d.addr, port });
  }

  function track(t) {
    tunnels.add(t);
    const done = () => { tunnels.delete(t); t.client.destroy(); t.upstream.destroy(); };
    t.client.on('close', done); t.upstream.on('close', done);
    t.client.on('error', done); t.upstream.on('error', done);
  }

  function deny(sock, code, reason, extra = '') {
    if (sock.destroyed) return;
    const text = code === 403 ? 'Forbidden' : code === 502 ? 'Bad Gateway' : 'Bad Request';
    sock.end(`HTTP/1.1 ${code} ${text}\r\nX-Cage-Reason: ${reason}\r\n${extra}Content-Length: 0\r\nConnection: close\r\n\r\n`);
  }

  async function onConnect(req, client, head) {
    client.on('error', () => {});
    const hp = splitHostPort(req.url, 443);
    if (!hp) return deny(client, 400, 'bad-target');
    const { host, port } = hp;
    let d;
    try { d = await decideFor(host, port, cancel => client.once('close', cancel)); }
    catch { d = { action: 'deny', reason: 'error' }; }
    log({ host, port, method: 'CONNECT', decision: d.action, reason: d.reason });
    if (d.action !== 'allow') return deny(client, d.reason === 'dns-fail' ? 502 : 403, d.reason, d.pendingId ? `X-Cage-Pending: ${d.pendingId}\r\n` : '');
    if (client.destroyed) return;
    const upstream = connectUpstream(d, host, port);
    upstream.once('connect', () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head?.length) upstream.write(head);
      upstream.pipe(client); client.pipe(upstream);
    });
    upstream.once('error', () => { if (!client.destroyed && !client.bytesWritten) deny(client, 502, 'upstream'); else client.destroy(); });
    track({ host, port, via: d.via || 'internal', internal: !!d.internal, client, upstream });
  }

  async function onRequest(req, res) {
    let u;
    try { u = new URL(req.url); } catch { u = null; }
    if (!u || u.protocol !== 'http:') { res.writeHead(400, { 'x-cage-reason': 'absolute-http-only' }); return res.end(); }
    const host = normHost(u.hostname), port = Number(u.port) || 80;
    let d;
    try { d = await decideFor(host, port, cancel => req.socket.once('close', cancel)); }
    catch { d = { action: 'deny', reason: 'error' }; }
    log({ host, port, method: req.method, decision: d.action, reason: d.reason });
    if (d.action !== 'allow') {
      res.writeHead(d.reason === 'dns-fail' ? 502 : 403, { 'x-cage-reason': d.reason, ...(d.pendingId ? { 'x-cage-pending': d.pendingId } : {}) });
      return res.end();
    }
    const headers = { ...req.headers };
    for (const h of ['proxy-connection', 'proxy-authorization', 'connection', 'keep-alive']) delete headers[h];
    const opts = { method: req.method, path: u.pathname + u.search, headers, agent: false };
    if (d.internal) opts.socketPath = d.internal; else Object.assign(opts, { host: d.addr, port });
    const up = http.request(opts, r => { res.writeHead(r.statusCode, r.headers); r.pipe(res); });
    up.on('error', () => { if (!res.headersSent) { res.writeHead(502, { 'x-cage-reason': 'upstream' }); res.end(); } else res.destroy(); });
    up.on('socket', s => {
      // Track so network-off / allow removal can cut long-lived requests too.
      const t = { host, port, via: d.via || 'internal', internal: !!d.internal, client: req.socket, upstream: s };
      tunnels.add(t); s.once('close', () => tunnels.delete(t));
    });
    req.pipe(up);
  }

  // Kill tunnels that the new policy no longer permits.
  function onChange(policy) {
    const n = policy.network;
    for (const t of [...tunnels]) {
      if (t.internal) continue;
      let ok = n.enabled && !anyMatch(n.deny, t.host);
      if (ok && t.via === 'allow') ok = anyMatch(n.allow, t.host) || tempMatch(n.temp, t.host);
      if (ok && t.via === 'temp') ok = tempMatch(n.temp, t.host) || anyMatch(n.allow, t.host);
      if (ok && t.via === 'lan') ok = n.lan_default || anyMatch(n.allow, t.host) || tempMatch(n.temp, t.host);
      if (!ok) {
        tunnels.delete(t); t.client.destroy(); t.upstream.destroy();
        log({ host: t.host, port: t.port, decision: 'killed', reason: n.enabled ? 'policy' : 'network-off' });
      }
    }
    if (!n.enabled) for (const e of [...pending.values()]) finish(e, 'network-off');
  }

  return Object.assign(ev, {
    decide, listPending,
    tunnelCount: () => tunnels.size,
    async start() {
      fs.mkdirSync(path.dirname(paths.proxySock), { recursive: true, mode: 0o700 });
      try { fs.unlinkSync(paths.proxySock); } catch (e) { if (e.code !== 'ENOENT') throw e; }
      server = http.createServer(onRequest);
      server.on('connect', onConnect);
      server.on('clientError', (e, s) => { if (!s.destroyed) s.end('HTTP/1.1 400 Bad Request\r\n\r\n'); });
      await new Promise((res, rej) => { server.once('error', rej); server.listen(paths.proxySock, res); });
      fs.chmodSync(paths.proxySock, 0o600);
      store.on('change', onChange);
      return this;
    },
    async stop() {
      store.off('change', onChange);
      for (const e of [...pending.values()]) finish(e, 'shutdown');
      for (const t of tunnels) { t.client.destroy(); t.upstream.destroy(); }
      tunnels.clear();
      if (server) {
        server.closeAllConnections?.();
        await new Promise(r => server.close(() => r()));
        server = null;
      }
      try { fs.unlinkSync(paths.proxySock); } catch {}
    },
  });
}
