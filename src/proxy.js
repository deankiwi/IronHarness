// The sandbox's only way out: CONNECT + absolute-URI HTTP, host-side DNS, policy decisions and
// pending approvals. Runs inside your pi process, so every agent has its own proxy with its own
// rules. It requires Proxy-Authorization so nothing else can use it.
//
// Two separate things are controlled:
//   the internet     mode  off     nothing
//                          locked  only sites allowed for this agent; no questions
//                          ask     those plus your saved sites; anything else asks (default)
//                          open    any site
//   your Mac itself  mac   off | listed (chosen ports only) | ask | all
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import dns from 'node:dns/promises';
import crypto from 'node:crypto';

export const NET_MODES = ['off', 'locked', 'ask', 'open'];
export const MAC_MODES = ['off', 'listed', 'ask', 'all'];
const PENDING_MS = 120_000;
const WATCH_MS = 1000;

// What the agent is told when it is refused. The point is to make it stop and ask rather than
// improvise: a block is a deliberate boundary, and working around one is the real risk.
const REASONS = {
  'deny-list': 'the user has blocked this host', 'network-off': 'the user has turned the network off',
  'locked': 'this session is locked to sites the user chose in advance, so no question was shown to them', 'mac-off': "the user has not opened that port on their computer",
  'port': 'only web ports are allowed', 'dns-fail': 'the name does not resolve', 'rebind': 'it resolves to a private address (if it is an internal site, the user can list it under network.lan in ~/.ironharness/policy.json)',
  'user-deny': 'the user said no', 'pending-timeout': 'the user has not approved it yet', 'upload-budget': 'it has received more data than the upload limit allows',
  'proxy-auth': 'bad proxy credentials',
  'served': "that port on the user's computer shows this sandbox's own localhost (the user is viewing it there); use localhost:<port> directly",
};
const BLOCK_WINDOW_MS = 5 * 60_000, ESCALATE_AT = 3, ALERT_AT = 5;

// Private / loopback / link-local ranges counted as "LAN".
const LAN = new net.BlockList();
for (const [a, p] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.168.0.0', 16]]) LAN.addSubnet(a, p, 'ipv4');
for (const [a, p] of [['::1', 128], ['::', 128], ['fc00::', 7], ['fe80::', 10]]) LAN.addSubnet(a, p, 'ipv6');
const LINK_LOCAL = new net.BlockList();
LINK_LOCAL.addSubnet('169.254.0.0', 16, 'ipv4'); LINK_LOCAL.addSubnet('fe80::', 10, 'ipv6');
const LOOPBACK = new net.BlockList();
LOOPBACK.addSubnet('127.0.0.0', 8, 'ipv4'); LOOPBACK.addSubnet('0.0.0.0', 8, 'ipv4');
LOOPBACK.addAddress('::1', 'ipv6'); LOOPBACK.addAddress('::', 'ipv6');

const inList = (list, ip) => {
  const fam = net.isIP(ip);
  if (!fam) return false;
  const m = fam === 6 && /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (m) return list.check(m[1], 'ipv4');
  return list.check(ip, fam === 4 ? 'ipv4' : 'ipv6');
};
export const isPrivateIP = ip => inList(LAN, ip);
const isLinkLocal = ip => inList(LINK_LOCAL, ip);
/** Is this address this computer: loopback or one of its own interfaces? */
export const isMyAddress = ip => {
  if (inList(LOOPBACK, ip)) return true;
  // Compared as addresses, not text: one address has many spellings.
  const mine = new net.BlockList();
  for (const i of Object.values(os.networkInterfaces()).flat()) {
    const address = i.address.split('%')[0], family = net.isIP(address);
    if (family) mine.addAddress(address, family === 4 ? 'ipv4' : 'ipv6');
  }
  return inList(mine, ip);
};

export function normHost(h) {
  h = String(h || '').trim().toLowerCase().replace(/\.$/, '');
  if (h.startsWith('[') && h.endsWith(']')) h = h.slice(1, -1);
  return h;
}

/** Names that mean "the computer pi is running on". */
export function isMacName(host) {
  const h = normHost(host), me = os.hostname().toLowerCase().replace(/\.local$/, '');
  return h === 'localhost' || h.endsWith('.localhost') || h === 'host.docker.internal' || h === 'host.orb.internal' ||
    h === me || h === `${me}.local` || (!!net.isIP(h) && isMyAddress(h));
}

// Exact host, or "*.example.com" for any subdomain (not the apex).
export function hostMatches(pattern, host) {
  pattern = normHost(pattern); host = normHost(host);
  if (pattern.startsWith('*.')) return host.endsWith(pattern.slice(1)) && host.length > pattern.length - 1;
  return pattern === host;
}
const anyMatch = (list, host) => [...(list || [])].some(p => hostMatches(p, host));

// Names that are local by nature, so resolving to a private IP is expected.
const isLocalName = h => net.isIP(h) || !h.includes('.') || /\.(local|lan|home\.arpa|internal|localdomain)$/.test(h);

function splitHostPort(s, defPort) {
  const m = /^\[([^\]]+)\](?::(\d+))?$/.exec(s) || /^([^:]+)(?::(\d+))?$/.exec(s);
  if (!m) return null;
  const port = m[2] ? Number(m[2]) : defPort;
  if (!port || port < 1 || port > 65535) return null;
  return { host: normHost(m[1]), port };
}

/**
 * `settings` is what applies to this agent only: { mode, mac, allow: [site], ports: [number] }.
 * Anything left out comes from the saved policy.
 */
export function create({ store, settings = {}, pendingTimeoutMs = PENDING_MS, watchMs = WATCH_MS, lookup, listen = { host: '127.0.0.1', port: 0 }, auth = null } = {}) {
  const ev = new EventEmitter();
  const resolve = lookup || (async host => (await dns.lookup(host, { all: true })).map(a => a.address));
  const saved = () => store.get().network;
  const mode = NET_MODES.includes(settings.mode) ? settings.mode : saved().mode;
  const me = {
    mode,
    // A locked agent doesn't inherit anything it wasn't given.
    mac: MAC_MODES.includes(settings.mac) ? settings.mac : mode === 'locked' ? (settings.ports?.length ? 'listed' : 'off') : saved().mac,
    allow: new Set((settings.allow || []).map(normHost)),
    block: new Set(),
    ports: new Set((settings.ports || []).map(Number)),
    blockedPorts: new Set(),
    lan: new Set(),        // sites you said may lead to a private address (as saved in network.lan)
    served: new Set(),     // ports on this computer that lead back into the sandbox (/sandbox serve)
    services: new Set(),   // IronHarness's own read-only filters you approved (Docker, Kubernetes)
    // What sensitive data this agent has read (an MCP server's name), or null. While set, only sites
    // already allowed pass, even with the internet "open": anything new asks, so nothing slips out unseen.
    guarded: null,
  };
  const pending = new Map();      // id -> { id, host, port, mac, lan, key, ts, waiters, timer }
  const blocks = [];              // timestamps of recent refusals, for escalation + alerts
  let lastAlert = 0;
  const usage = new Map();        // host -> [{ ts, bytes }] bytes sent *to* the host
  const raised = new Map();       // host -> KB, limits you raised for this agent
  const totals = new Map();       // host -> bytes sent in all, for the log
  const overBudget = new Map();   // host -> { host, sent, limit, ts, until }
  const tunnels = new Set();      // { host, port, client, upstream }
  let server = null;

  const log = e => { try { store.log({ type: 'net', ...e }); } catch {} };

  // ---- the rules ----

  function macRule(port) {
    const yes = { action: 'allow', reason: 'mac', addr: 'localhost', mac: true };
    // Approved separately, whatever the Mac setting; each needs its own token as well.
    if (me.services.has(port)) return { ...yes, addr: '127.0.0.1' };
    // Going out to it would only come back in, round and round.
    if (me.served.has(port)) return { action: 'deny', reason: 'served' };
    if (me.mac === 'off') return { action: 'deny', reason: 'mac-off' };
    if (me.mac === 'all') return yes;
    if (me.blockedPorts.has(port)) return { action: 'deny', reason: 'user-deny' };
    if (me.ports.has(port) || (me.mode !== 'locked' && saved().mac_ports.includes(port))) return yes;
    return me.mac === 'ask' ? { action: 'pending', mac: true } : { action: 'deny', reason: 'mac-off' };
  }

  // Rules that need no network lookup. 'pass' means: allowed, go on to resolve the name.
  function rule(host, port) {
    if (isMacName(host)) return macRule(port);
    const p = saved();
    if (me.mode === 'off') return { action: 'deny', reason: 'network-off' };
    if (me.mode !== 'open' && !p.ports.includes(port)) return { action: 'deny', reason: 'port' };
    if (anyMatch(p.deny, host)) return { action: 'deny', reason: 'deny-list' };
    if (anyMatch(me.block, host)) return { action: 'deny', reason: 'user-deny' };
    if (anyMatch(me.allow, host) || (me.mode !== 'locked' && (me.guarded || me.mode === 'ask') && anyMatch(p.allow, host))) return { action: 'pass' };
    if (me.mode === 'open' && !me.guarded) return { action: 'pass' };
    return me.mode === 'locked' ? { action: 'deny', reason: 'locked' } : { action: 'pending' };
  }

  const lanAllowed = host => me.lan.has(host) || anyMatch(saved().lan, host);

  // Returns { action: 'allow'|'deny'|'pending', reason, addr?, mac?, lan? }. `lan` is the private address
  // a public-looking name leads to.
  async function evaluate(host, port) {
    // Nothing is looked up before it is allowed: a name can carry data to whoever runs its DNS.
    const r = rule(host, port);
    if (r.action !== 'pass') return r;
    const ob = overBudget.get(host);
    if (ob) { if (ob.until > Date.now()) return { action: 'deny', reason: 'upload-budget' }; overBudget.delete(host); }
    let addrs;
    try { addrs = net.isIP(host) ? [host] : await resolve(host); }
    catch { return { action: 'deny', reason: 'dns-fail' }; }
    if (!addrs.length) return { action: 'deny', reason: 'dns-fail' };
    // DNS rebinding guard: a name must never lead to this computer, nor quietly, if public-looking, to the LAN.
    // Your work's internal sites do lead there, so that is a question (or an entry under network.lan).
    if (addrs.some(isMyAddress)) return { action: 'deny', reason: 'rebind' };
    // Nor to a link-local address: no internal site lives there, but cloud machines hand out logins on one.
    if (!isLocalName(host) && addrs.some(isLinkLocal)) return { action: 'deny', reason: 'rebind' };
    const lan = isLocalName(host) ? undefined : addrs.find(isPrivateIP);
    if (lan && !lanAllowed(host)) return me.mode === 'locked' ? { action: 'deny', reason: 'rebind' } : { action: 'pending', lan };
    return { action: 'allow', reason: me.mode, addr: addrs[0], lan };
  }

  // Resolve a decision, waiting for the user if needed. Returns final decision.
  async function decideFor(host, port, onWait) {
    let d = await evaluate(host, port), asked = null;
    while (d.action === 'pending') {
      const key = d.mac ? `mac:${port}` : d.lan ? `lan:${host}` : host;
      if (key === asked) return { action: 'deny', reason: 'user-deny' };
      asked = key;
      const outcome = await answerTo(key, d, host, port, onWait);
      if (outcome !== 'allowed') return { action: 'deny', reason: outcome };
      // Evaluate again so the other checks (deny list, where the name leads) still apply.
      d = await evaluate(host, port);
    }
    return d;
  }

  // Raise a question, or join the one already open. Resolves with 'allowed' or why not.
  function answerTo(key, d, host, port, onWait) {
    return new Promise(res => {
      let entry = [...pending.values()].find(e => e.key === key);
      if (!entry) {
        entry = { id: crypto.randomUUID(), key, host, port, mac: !!d.mac, lan: d.lan, ts: Date.now(), waiters: new Set([res]) };
        entry.timer = setTimeout(() => finish(entry, 'pending-timeout'), pendingTimeoutMs);
        entry.timer.unref?.();
        pending.set(entry.id, entry);
        log({ host, port, decision: 'pending', lan: d.lan });
        ev.emit('pending', { id: entry.id, host, port, mac: entry.mac, lan: entry.lan, ts: entry.ts });
      } else entry.waiters.add(res);
      onWait?.(() => entry.waiters.delete(res));
    });
  }

  function finish(entry, outcome) {
    if (!pending.delete(entry.id)) return;
    clearTimeout(entry.timer);
    ev.emit('resolved', { id: entry.id, host: entry.host, port: entry.port, decision: outcome });
    for (const res of entry.waiters) res(outcome);
  }

  /** action: 'session' (this agent), 'allow' (saved, every agent) or 'deny'. */
  function decide(id, action, { once = false } = {}) {
    const e = pending.get(id);
    if (!e) return false;
    if (e.lan && action !== 'deny') action === 'session' ? me.lan.add(e.host) : store.update(p => { p.network.lan.push(e.host); });
    else if (action === 'session') e.mac ? me.ports.add(e.port) : me.allow.add(e.host);
    else if (action === 'allow') save(e.mac ? `mac:${e.port}` : e.host, 'allow');
    else if (action === 'deny') { if (!once) e.mac ? me.blockedPorts.add(e.port) : me.block.add(e.host); }
    else throw new Error('bad action: ' + action);
    log({ host: e.host, port: e.port, decision: 'user-' + action });
    finish(e, action === 'deny' ? 'user-deny' : 'allowed');
    recheck();
    return true;
  }

  // ---- changing the rules ----

  // `target` is a site, or "mac:<port>".
  const parse = target => {
    const m = /^mac:(\d+)$/.exec(target);
    return m ? { port: Number(m[1]) } : { host: normHost(target.replace(/^[a-z]+:\/\//i, '').split('/')[0]) };
  };

  /** Edit the saved lists, which every agent reads. list: 'allow' | 'block' | null (remove). */
  function save(target, list) { saveRule(store, target, list); }

  /** Change a rule for this agent (or, with always, for every agent). */
  function set(target, list, { always = false } = {}) {
    const { host, port } = parse(target);
    if (port) { me.ports.delete(port); me.blockedPorts.delete(port); }
    else { me.allow.delete(host); me.block.delete(host); if (!list) me.lan.delete(host); }
    if (always || !list) save(target, list);
    else if (port) (list === 'allow' ? me.ports : me.blockedPorts).add(port);
    else (list === 'allow' ? me.allow : me.block).add(host);
    if (port && list === 'allow' && me.mac === 'off') me.mac = 'listed';
    log({ rule: list || 'remove', target, always: always || !list });
    recheck();
    return host || `port ${port} on your Mac`;
  }

  function setMode(next) { me.mode = next; log({ mode: next }); recheck(); }
  function setMac(next) { me.mac = next; log({ mac: next }); recheck(); }
  /** Mark this agent as having read sensitive data (`what` names it), or clear that with null. */
  function guard(what) { if (me.guarded === what) return; me.guarded = what; log({ guarded: what }); recheck(); }
  /** Open or close one of IronHarness's own filters on this computer (see cluster.js). */
  function service(port, open) { open ? me.services.add(port) : me.services.delete(port); log({ service: port, open }); recheck(); }
  const servicePorts = () => [...me.services].sort((a, b) => a - b);
  /** Ports on this computer that lead into the sandbox: the agent can't reach those as services. */
  function setServed(ports) { me.served = new Set(ports.map(Number)); recheck(); }

  // Cut connections the rules no longer permit, and release questions that are now moot.
  function recheck() {
    for (const t of [...tunnels]) {
      const r = rule(t.host, t.port);
      if ((r.action === 'pass' || r.action === 'allow') && (!t.lan || lanAllowed(t.host))) continue;
      tunnels.delete(t); t.client.destroy(); t.upstream.destroy();
      log({ host: t.host, port: t.port, decision: 'cut' });
    }
    for (const e of [...pending.values()]) {
      const r = rule(e.host, e.port);
      if (r.action === 'pass' || r.action === 'allow') { if (!e.lan || lanAllowed(e.host)) finish(e, 'allowed'); }
      else if (r.action === 'deny') finish(e, r.reason);
    }
    ev.emit('rules');
  }

  const state = () => ({ mode: me.mode, mac: me.mac, allow: [...me.allow], block: [...me.block], ports: [...me.ports], guarded: me.guarded });

  /** Ports on this computer that have been opened by number (not just covered by "all"). */
  function openPorts() {
    if (me.mac === 'off') return [];
    const all = [...me.ports, ...(me.mode === 'locked' ? [] : saved().mac_ports)];
    return [...new Set(all)].filter(p => !me.blockedPorts.has(p) && !me.served.has(p)).sort((a, b) => a - b);
  }

  // ---- upload limit ----
  // TLS hides *what* is sent but not how much, and an agent that is quietly pushing a codebase
  // somewhere sends far more than one that is fetching a web page.
  function budgetFor(host) {
    const n = saved();
    const own = Object.entries(n.upload_overrides || {}).find(([k]) => hostMatches(k, host));
    return { bytes: (raised.get(host) ?? (own ? own[1] : n.upload_kb ?? 512)) * 1024, windowMs: (n.upload_window_min ?? 10) * 60_000 };
  }
  function addUpload(host, bytes) {
    if (isMacName(host)) return; // it hasn't left your computer
    totals.set(host, (totals.get(host) || 0) + bytes);
    const now = Date.now();
    const { bytes: limit, windowMs } = budgetFor(host);
    if (!limit) return; // 0 = unlimited
    const arr = usage.get(host) || []; usage.set(host, arr);
    arr.push({ ts: now, bytes });
    while (arr.length && arr[0].ts < now - windowMs) arr.shift();
    const sent = arr.reduce((a, x) => a + x.bytes, 0);
    if (sent > limit && !overBudget.has(host)) {
      overBudget.set(host, { host, sent, limit, ts: now, until: now + windowMs });
      for (const t of [...tunnels]) if (t.host === host) { tunnels.delete(t); t.client.destroy(); t.upstream.destroy(); }
      const a = { kind: 'upload-budget', host, sent, limit, message: `The agent tried to send ${(sent / 1024).toFixed(0)} KB to ${host} (limit ${(limit / 1024).toFixed(0)} KB per ${windowMs / 60000} min). Connection cut.` };
      log({ decision: 'alert', ...a });
      ev.emit('alert', a);
    }
  }
  /** Let a host receive more data from this agent: raise its limit to `kb` and clear the block. */
  function raiseBudget(host, kb) {
    host = normHost(host);
    raised.set(host, Math.max(1, Number(kb) || 10240));
    overBudget.delete(host); usage.delete(host);
    log({ host, decision: 'budget-raised', kb });
  }

  // ---- connections ----

  // Basic auth on Proxy-Authorization; the password is the proxy token.
  function authed(req) {
    if (!auth) return true;
    const m = /^Basic (.+)$/i.exec(String(req.headers['proxy-authorization'] || ''));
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
      log({ decision: 'alert', ...a });
      ev.emit('alert', a);
    }
    const n = blocks.length;
    return (n >= ESCALATE_AT ? `You have now been blocked ${n} times in the last 5 minutes. STOP retrying and do not look for another route. ` : '') +
      `IronHarness blocked the connection to ${host}:${port} (${REASONS[reason] || reason}). This is a deliberate boundary the user set, not a fault to fix. ` +
      `Do not try to get around it (other hosts or mirrors, proxies, tunnels, changing proxy settings or environment). ` +
      (reason === 'locked' ? `Tell the user no prompt will appear: if they want it, they can type /sandbox allow ${host}. ` : '') +
      `Stop, tell the user what you were trying to reach and why, and let them decide.`;
  }

  function deny(sock, code, reason, message = '') {
    if (sock.destroyed) return;
    // The reason phrase is the part most clients print (e.g. Python's "Tunnel connection failed: 403 ..."),
    // so the instruction to stop goes there as well as in the body.
    const text = code === 407 ? 'Proxy Authentication Required' : message ? `Blocked by IronHarness (${REASONS[reason] || reason}). Do not work around this; ask the user` : { 502: 'Bad Gateway' }[code] || 'Bad Request';
    const extra = code === 407 ? 'Proxy-Authenticate: Basic realm="ironharness"\r\n' : '';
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
    if (d.action !== 'allow') return deny(client, d.reason === 'dns-fail' ? 502 : 403, d.reason, note(host, port, d.reason));
    if (client.destroyed) return;
    const upstream = net.connect({ host: d.addr, port });
    upstream.once('connect', () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      // Data sent along with the request itself counts too.
      if (head?.length) { addUpload(host, head.length); if (!overBudget.has(host)) upstream.write(head); }
      upstream.pipe(client); client.pipe(upstream);
    });
    upstream.once('error', () => { if (!client.destroyed && !client.bytesWritten) deny(client, 502, 'upstream'); else client.destroy(); });
    const t = { host, port, client, upstream, lan: d.lan };
    tunnels.add(t);
    client.on('data', c => addUpload(host, c.length));
    const done = () => { tunnels.delete(t); client.destroy(); upstream.destroy(); };
    client.on('close', done); upstream.on('close', done);
    client.on('error', done); upstream.on('error', done);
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
    const refuse = (code, reason) => { const msg = note(host, port, reason) + '\n'; res.writeHead(code, { 'x-ih-reason': reason, 'content-type': 'text/plain' }); res.end(msg); };
    if (d.action !== 'allow') return refuse(d.reason === 'dns-fail' ? 502 : 403, d.reason);
    const headers = { ...req.headers };
    for (const h of ['proxy-connection', 'proxy-authorization', 'connection', 'keep-alive']) delete headers[h];
    // The name you approved, not one the client slipped into the header. Dev servers on your Mac
    // expect to be called "localhost".
    headers.host = d.mac ? `localhost:${port}` : u.host;
    // Without TLS the address and headers can carry data too, so they count as sent.
    addUpload(host, req.url.length + req.rawHeaders.join('').length);
    if (overBudget.has(host)) return refuse(403, 'upload-budget');
    const up = http.request({ method: req.method, path: u.pathname + u.search, headers, agent: false, host: d.addr, port },
      r => { res.writeHead(r.statusCode, r.headers); r.pipe(res); });
    up.on('error', () => { if (!res.headersSent) { res.writeHead(502, { 'x-ih-reason': 'upstream' }); res.end(); } else res.destroy(); });
    req.on('data', c => addUpload(host, c.length));
    up.on('socket', s => {
      const t = { host, port, client: req.socket, upstream: s, lan: d.lan };
      tunnels.add(t); s.once('close', () => tunnels.delete(t));
    });
    req.pipe(up);
  }

  Object.defineProperty(ev, 'port', { get: () => server?.address()?.port });
  return Object.assign(ev, {
    decide, set, setMode, setMac, guard, setServed, state, openPorts, raiseBudget, service, servicePorts,
    /** Would connecting there raise a question right now? Looks nothing up. */
    wouldAsk: (host, port) => rule(normHost(host), port).action === 'pending',
    listPending: () => [...pending.values()].map(({ id, host, port, mac, ts }) => ({ id, host, port, mac, ts })),
    async start() {
      server = http.createServer(onRequest);
      server.on('connect', onConnect);
      server.on('clientError', (e, s) => { if (!s.destroyed) s.end('HTTP/1.1 400 Bad Request\r\n\r\n'); });
      await new Promise((res, rej) => { server.once('error', rej); server.listen(listen.port, listen.host, res); });
      // Another agent or `ih allow|block|remove` can change the saved lists.
      store.on('change', recheck);
      if (store.paths) fs.watchFile(store.paths.policy, { interval: watchMs, persistent: false }, recheck);
      return this;
    },
    async stop() {
      store.off('change', recheck);
      if (store.paths) fs.unwatchFile(store.paths.policy, recheck);
      for (const e of [...pending.values()]) finish(e, 'network-off');
      for (const t of tunnels) { t.client.destroy(); t.upstream.destroy(); }
      tunnels.clear();
      if (totals.size) log({ sent: Object.fromEntries(totals) });
      totals.clear();
      if (server) {
        server.closeAllConnections?.();
        await new Promise(r => server.close(() => r()));
        server = null;
      }
    },
  });
}

/** Edit the saved lists. target: a site or "mac:<port>"; list: 'allow' | 'block' | null (remove). */
export function saveRule(store, target, list) {
  const port = Number(/^mac:(\d+)$/.exec(target)?.[1] || 0);
  const host = normHost(String(target).replace(/^[a-z]+:\/\//i, '').split('/')[0]);
  store.update(p => {
    const n = p.network;
    if (port) {
      n.mac_ports = n.mac_ports.filter(x => x !== port);
      if (list === 'allow') n.mac_ports.push(port);
      return;
    }
    n.allow = n.allow.filter(h => normHost(h) !== host);
    n.deny = n.deny.filter(h => normHost(h) !== host);
    if (list === 'allow') n.allow.push(host);
    if (list === 'block') n.deny.push(host);
    if (!list) n.lan = n.lan.filter(h => normHost(h) !== host);
  });
}
