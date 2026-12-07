// The sandbox's only way out: CONNECT + absolute-URI HTTP, host-side DNS, policy decisions and
// pending approvals. Runs inside your pi process; the sandbox's gate relays to it. It requires
// Proxy-Authorization so nothing else on this machine can use it.
import { EventEmitter } from 'node:events';
import http from 'node:http';
import net from 'node:net';
import dns from 'node:dns/promises';
import crypto from 'node:crypto';

const PENDING_MS = 120_000;

// What the agent is told when it is refused. The point is to make it stop and ask rather than
// improvise: a block is a deliberate boundary, and working around one is the real risk.
const REASONS = {
  'deny-list': 'the user has blocked this host', 'network-off': 'the user has turned the network off',
  'port': 'only web ports are allowed', 'dns-fail': 'the name does not resolve', 'rebind': 'it resolves to a private address',
  'user-deny': 'the user said no', 'pending-timeout': 'the user has not approved it yet', 'upload-budget': 'it has received more data than the upload limit allows',
  'proxy-auth': 'bad proxy credentials',
};
const BLOCK_WINDOW_MS = 5 * 60_000, ESCALATE_AT = 3, ALERT_AT = 5;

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

export function create({ store, pendingTimeoutMs = PENDING_MS, lookup, listen = { host: '127.0.0.1', port: 0 }, auth = null } = {}) {
  const ev = new EventEmitter();
  const resolve = lookup || (async host => (await dns.lookup(host, { all: true })).map(a => a.address));
  const pending = new Map();      // id -> { id, host, port, ts, waiters: Set, timer }
  const blocks = [];              // timestamps of recent refusals, for escalation + alerts
  let lastAlert = 0;
  const usage = new Map();        // host -> [{ ts, bytes }] bytes sent *to* the host
  const overBudget = new Map();   // host -> { host, sent, limit, ts, until }
  const tunnels = new Set();      // { host, port, via, client, upstream }
  const session = new Map();      // host -> 'allow' | 'deny', answers that last until pi exits
  let server = null;

  const log = (e) => { try { store.log({ kind: 'net', ...e }); } catch {} };

  // Returns { action: 'allow'|'deny'|'pending', reason, addr? }
  async function evaluate(host, port) {
    const p = store.get().network;
    if (!p.enabled) return { action: 'deny', reason: 'network-off' };
    if (!(p.ports || []).includes(port)) return { action: 'deny', reason: 'port' };
    if (anyMatch(p.deny, host)) return { action: 'deny', reason: 'deny-list' };
    const ob = overBudget.get(host);
    if (ob) { if (ob.until > Date.now()) return { action: 'deny', reason: 'upload-budget' }; overBudget.delete(host); }
    if (session.get(host) === 'deny') return { action: 'deny', reason: 'user-deny' };
    const via = session.get(host) === 'allow' ? 'session' : anyMatch(p.allow, host) ? 'allow' : tempMatch(p.temp, host) ? 'temp' : null;
    // Ask before resolving: a name can carry data to whoever runs its DNS server.
    if (!via && !p.lan_default) return { action: 'pending' };
    let addrs;
    try { addrs = net.isIP(host) ? [host] : await resolve(host); }
    catch { return { action: 'deny', reason: 'dns-fail' }; }
    if (!addrs.length) return { action: 'deny', reason: 'dns-fail' };
    const anyPrivate = addrs.some(isPrivateIP), allPrivate = addrs.every(isPrivateIP);
    // DNS rebinding guard: a public-looking name pointing at the LAN.
    if (!p.lan_default && anyPrivate && !isLocalName(host)) return { action: 'deny', reason: 'rebind' };
    const addr = addrs[0];
    if (via) return { action: 'allow', reason: via, via, addr };
    if (allPrivate) return { action: 'allow', reason: 'lan', via: 'lan', addr };
    return { action: 'pending' };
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
      if (decision === 'allow' || decision === 'allow-temp' || decision === 'session') {
        // Re-evaluate (store now updated) so ports/rebind checks still apply.
        evaluate(entry.host, w.port).then(d => w.res(d.action === 'pending' ? { action: 'deny', reason: 'pending' } : d),
          () => w.res({ action: 'deny', reason: 'error' }));
      } else w.res({ action: 'deny', reason: decision === 'timeout' ? 'pending-timeout' : decision === 'deny' ? 'user-deny' : decision, pendingId: entry.id });
    }
  }

  function decide(id, action, { minutes = 60, remember = false, once = false } = {}) {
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
    } else if (action === 'session') {
      session.set(host, 'allow');
    } else if (action === 'deny') {
      if (!once) session.set(host, 'deny'); // don't ask again for the same host this session
      if (remember) store.update(p => { if (!p.network.deny.includes(host)) p.network.deny.push(host); });
    } else throw new Error('bad action: ' + action);
    log({ host, port: entry.port, decision: 'user-' + action, id, ...(action === 'allow-temp' ? { minutes } : {}), ...(remember ? { remember } : {}) });
    finish(entry, action);
    return true;
  }

  const listPending = () => [...pending.values()].map(({ id, host, port, ts }) => ({ id, host, port, ts }));

  // ---- connections ----
  const connectUpstream = (d, port) => net.connect({ host: d.addr, port });

  // Upload accounting. TLS hides *what* is sent but not how much, and an agent that is quietly
  // pushing a codebase somewhere sends far more than one that is fetching a web page.
  function budgetFor(host) {
    const n = store.get().network;
    const own = Object.entries(n.upload_overrides || {}).find(([k]) => hostMatches(k, host));
    return { bytes: (own ? own[1] : n.upload_kb ?? 512) * 1024, windowMs: (n.upload_window_min ?? 10) * 60_000 };
  }
  function addUpload(host, bytes) {
    const now = Date.now();
    const { bytes: limit, windowMs } = budgetFor(host);
    if (!limit) return; // 0 = unlimited
    const arr = usage.get(host) || []; usage.set(host, arr);
    arr.push({ ts: now, bytes });
    while (arr.length && arr[0].ts < now - windowMs) arr.shift();
    const sent = arr.reduce((a, x) => a + x.bytes, 0);
    if (sent > limit && !overBudget.has(host)) {
      const hit = { host, sent, limit, ts: now, until: now + windowMs };
      overBudget.set(host, hit);
      for (const t of [...tunnels]) if (t.host === host) { tunnels.delete(t); t.client.destroy(); t.upstream.destroy(); }
      const a = { kind: 'upload-budget', host, sent, limit, message: `The agent tried to send ${(sent / 1024).toFixed(0)} KB to ${host} (limit ${(limit / 1024).toFixed(0)} KB per ${windowMs / 60000} min). Connection cut.` };
      store.log({ type: 'alert', ...a });
      ev.emit('alert', a);
    }
  }
  const uploadStats = () => {
    const now = Date.now(); const out = [];
    for (const [host, arr] of usage) {
      const { bytes: limit, windowMs } = budgetFor(host);
      const sent = arr.filter(x => x.ts >= now - windowMs).reduce((a, x) => a + x.bytes, 0);
      if (sent) out.push({ host, sent, limit, blocked: overBudget.has(host) });
    }
    return out.sort((a, b) => b.sent - a.sent);
  };
  /** Let a host receive more data: raise its limit to `kb` and clear the block. */
  function raiseBudget(host, kb) {
    host = normHost(host);
    store.update(p => { (p.network.upload_overrides ||= {})[host] = Math.max(1, Number(kb) || 10240); });
    overBudget.delete(host); usage.delete(host);
    store.log({ type: 'net', kind: 'net', host, decision: 'budget-raised', kb });
  }
  const listBudgetHits = () => [...overBudget.values()].filter(h => h.until > Date.now());

  function track(t) {
    tunnels.add(t);
    t.client.on('data', c => addUpload(t.host, c.length));
    const done = () => { tunnels.delete(t); t.client.destroy(); t.upstream.destroy(); };
    t.client.on('close', done); t.upstream.on('close', done);
    t.client.on('error', done); t.upstream.on('error', done);
  }

  // Basic auth on Proxy-Authorization; the password is the proxy token.
  function authed(req) {
    if (!auth) return true;
    const h = String(req.headers['proxy-authorization'] || '');
    const m = /^Basic (.+)$/i.exec(h);
    if (!m) return false;
    const given = Buffer.from(Buffer.from(m[1], 'base64').toString().split(':').slice(1).join(':'));
    const want = Buffer.from(auth);
    return given.length === want.length && crypto.timingSafeEqual(given, want);
  }

  function note(host, port, reason) {
    const now = Date.now();
    blocks.push(now);
    while (blocks.length && blocks[0] < now - BLOCK_WINDOW_MS) blocks.shift();
    if (blocks.length >= ALERT_AT && now - lastAlert > BLOCK_WINDOW_MS) {
      lastAlert = now;
      const a = { kind: 'repeated-blocks', count: blocks.length, host, message: `The agent has been blocked ${blocks.length} times in 5 minutes (latest: ${host}). It may be trying to get around a restriction.` };
      store.log({ type: 'alert', ...a });
      ev.emit('alert', a);
    }
    const n = blocks.length;
    const why = REASONS[reason] || reason;
    return (n >= ESCALATE_AT ? `You have now been blocked ${n} times in the last 5 minutes. STOP retrying and do not look for another route. ` : '') +
      `IronHarness blocked the connection to ${host}:${port} (${why}). This is a deliberate boundary the user set, not a fault to fix. ` +
      `Do not try to get around it (other hosts or mirrors, proxies, tunnels, changing proxy settings or environment). ` +
      `Stop, tell the user what you were trying to reach and why, and let them decide.`;
  }

  function deny(sock, code, reason, extra = '', message = '') {
    if (sock.destroyed) return;
    // The reason phrase is the part most clients print (e.g. Python's "Tunnel connection failed: 403 ..."),
    // so the instruction to stop goes there as well as in the body.
    const text = code === 407 ? 'Proxy Authentication Required' : message ? `Blocked by IronHarness (${REASONS[reason] || reason}). Do not work around this; ask the user` : { 403: 'Forbidden', 502: 'Bad Gateway' }[code] || 'Bad Request';
    if (code === 407) extra += 'Proxy-Authenticate: Basic realm="ironharness"\r\n';
    const body = message ? message + '\n' : '';
    sock.end(`HTTP/1.1 ${code} ${text}\r\nX-IH-Reason: ${reason}\r\n${extra}Content-Type: text/plain\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`);
  }

  async function onConnect(req, client, head) {
    client.on('error', () => {});
    if (!authed(req)) return deny(client, 407, 'proxy-auth');
    const hp = splitHostPort(req.url, 443);
    if (!hp) return deny(client, 400, 'bad-target');
    const { host, port } = hp;
    let d;
    try { d = await decideFor(host, port, cancel => client.once('close', cancel)); }
    catch { d = { action: 'deny', reason: 'error' }; }
    log({ host, port, method: 'CONNECT', decision: d.action, reason: d.reason });
    if (d.action !== 'allow') return deny(client, d.reason === 'dns-fail' ? 502 : 403, d.reason, d.pendingId ? `X-IH-Pending: ${d.pendingId}\r\n` : '', note(host, port, d.reason));
    if (client.destroyed) return;
    const upstream = connectUpstream(d, port);
    upstream.once('connect', () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head?.length) upstream.write(head);
      upstream.pipe(client); client.pipe(upstream);
    });
    upstream.once('error', () => { if (!client.destroyed && !client.bytesWritten) deny(client, 502, 'upstream'); else client.destroy(); });
    track({ host, port, via: d.via, client, upstream });
  }

  async function onRequest(req, res) {
    if (!authed(req)) { res.writeHead(407, { 'proxy-authenticate': 'Basic realm="ironharness"', 'x-ih-reason': 'proxy-auth' }); return res.end(); }
    let u;
    try { u = new URL(req.url); } catch { u = null; }
    if (!u || u.protocol !== 'http:') { res.writeHead(400, { 'x-ih-reason': 'absolute-http-only' }); return res.end(); }
    const host = normHost(u.hostname), port = Number(u.port) || 80;
    let d;
    try { d = await decideFor(host, port, cancel => req.socket.once('close', cancel)); }
    catch { d = { action: 'deny', reason: 'error' }; }
    log({ host, port, method: req.method, decision: d.action, reason: d.reason });
    if (d.action !== 'allow') {
      const msg = note(host, port, d.reason) + '\n';
      res.writeHead(d.reason === 'dns-fail' ? 502 : 403, { 'x-ih-reason': d.reason, 'content-type': 'text/plain', ...(d.pendingId ? { 'x-ih-pending': d.pendingId } : {}) });
      return res.end(msg);
    }
    const headers = { ...req.headers };
    for (const h of ['proxy-connection', 'proxy-authorization', 'connection', 'keep-alive']) delete headers[h];
    headers.host = u.host; // the name you approved, not one the client slipped into the header
    // Without TLS the address and headers can carry data too, so they count as sent.
    addUpload(host, req.url.length + req.rawHeaders.join('').length);
    if (overBudget.has(host)) { res.writeHead(403, { 'x-ih-reason': 'upload-budget' }); return res.end(note(host, port, 'upload-budget') + '\n'); }
    const opts = { method: req.method, path: u.pathname + u.search, headers, agent: false, host: d.addr, port };
    const up = http.request(opts, r => { res.writeHead(r.statusCode, r.headers); r.pipe(res); });
    up.on('error', () => { if (!res.headersSent) { res.writeHead(502, { 'x-ih-reason': 'upstream' }); res.end(); } else res.destroy(); });
    req.on('data', c => addUpload(host, c.length));
    up.on('socket', s => {
      // Track so network-off / allow removal can cut long-lived requests too.
      const t = { host, port, via: d.via, client: req.socket, upstream: s };
      tunnels.add(t); s.once('close', () => tunnels.delete(t));
    });
    req.pipe(up);
  }

  // Kill tunnels that the new policy no longer permits.
  function onChange(policy) {
    const n = policy.network;
    for (const t of [...tunnels]) {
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

  Object.defineProperty(ev, 'port', { get: () => server?.address()?.port });
  /** Forget a session answer (used when you change your mind with /net allow|block). */
  const forget = host => session.delete(normHost(host));
  const sessionHosts = () => [...session].filter(([, v]) => v === 'allow').map(([h]) => h);

  return Object.assign(ev, {
    decide, listPending, uploadStats, raiseBudget, listBudgetHits, forget, sessionHosts,
    tunnelCount: () => tunnels.size,
    async start() {
      server = http.createServer(onRequest);
      server.on('connect', onConnect);
      server.on('clientError', (e, s) => { if (!s.destroyed) s.end('HTTP/1.1 400 Bad Request\r\n\r\n'); });
      await new Promise((res, rej) => { server.once('error', rej); server.listen(listen.port, listen.host, res); });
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
    },
  });
}
