// Web UI + JSON API on 127.0.0.1:7070. Token auth via cookie (set from ?token=)
// or "Authorization: Bearer". Host/Origin checks block CSRF and DNS rebinding.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const STATIC = path.join(path.dirname(fileURLToPath(import.meta.url)), 'static');
const FILES = { '/': ['index.html', 'text/html; charset=utf-8'], '/app.js': ['app.js', 'text/javascript; charset=utf-8'] };
const HOST_RE = /^(\*\.)?([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
const IP_RE = /^[0-9a-f:.]+$/;
const NAME_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const MODES = ['ro', 'rw', 'off'];
const COOKIE = 'cage_token';

const httpErr = (status, msg) => Object.assign(new Error(msg), { status });

function validHost(h) {
  h = String(h || '').trim().toLowerCase().replace(/\.$/, '');
  if (!h || h.length > 253 || !(HOST_RE.test(h) || IP_RE.test(h))) throw httpErr(400, 'bad host');
  return h;
}

// lan: bind 0.0.0.0 and also accept allowHosts (the Pi's hostname/IPs) as Host/Origin.
export function create({ store, paths, proxy, extras = {}, port, host, lan = false, allowHosts = [] } = {}) {
  host = host || (lan ? '0.0.0.0' : '127.0.0.1');
  paths = paths || store.paths;
  port = port ?? (process.env.PI_CAGE_UI_PORT !== undefined ? Number(process.env.PI_CAGE_UI_PORT) : 7070);
  const token = store.token();
  const okHosts = new Set(['127.0.0.1', 'localhost', '[::1]', host, ...allowHosts.map(h => String(h).toLowerCase())]);
  okHosts.delete('0.0.0.0');
  const clients = new Set();
  let server = null;

  const safeEq = (a, b) => typeof a === 'string' && a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
  const cookieToken = req => (req.headers.cookie || '').split(/;\s*/).map(c => c.split('=')).find(([k]) => k === COOKIE)?.[1];
  const hostName = h => String(h || '').replace(/:\d+$/, '').toLowerCase();

  function send(res, status, body, headers = {}) {
    const json = typeof body !== 'string';
    res.writeHead(status, { 'content-type': json ? 'application/json' : 'text/plain', 'cache-control': 'no-store', ...headers });
    res.end(json ? JSON.stringify(body) : body);
  }

  function readJson(req) {
    return new Promise((resolve, reject) => {
      let size = 0; const chunks = [];
      req.on('data', c => { size += c.length; if (size > 65536) { reject(httpErr(413, 'too large')); req.destroy(); } else chunks.push(c); });
      req.on('end', () => { try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks)) : {}); } catch { reject(httpErr(400, 'bad json')); } });
      req.on('error', reject);
    });
  }

  function tailLog(n = 200) {
    let txt;
    try { txt = fs.readFileSync(paths.log, 'utf8'); } catch { return []; }
    const lines = txt.trimEnd().split('\n').slice(-Math.min(1000, Math.max(1, n)));
    return lines.flatMap(l => { try { return [JSON.parse(l)]; } catch { return []; } });
  }

  async function tools() {
    try { return extras.mcp?.listTools ? await extras.mcp.listTools() : null; } catch { return null; }
  }

  async function state() {
    return { policy: store.get(), pending: proxy?.listPending?.() || [], tools: await tools() };
  }

  // Refuse mount paths that would expose cage state or secrets to the sandbox.
  function checkMountPath(p) {
    if (typeof p !== 'string' || !path.isAbsolute(p)) throw httpErr(400, 'host_path must be absolute');
    let real;
    try { real = fs.realpathSync(p); } catch { throw httpErr(400, 'path does not exist'); }
    if (!fs.statSync(real).isDirectory()) throw httpErr(400, 'not a directory');
    const home = fs.realpathSync(paths.home);
    const within = (a, b) => a === b || a.startsWith(b + path.sep);
    const userHome = process.env.HOME && fs.existsSync(process.env.HOME) ? fs.realpathSync(process.env.HOME) : null;
    if (real === '/' || within(real, home) || within(home, real)) throw httpErr(400, 'path overlaps cage state');
    if (userHome && (real === userHome || ['.ssh', '.gnupg', '.aws', '.config'].some(d => within(real, path.join(userHome, d)))))
      throw httpErr(400, 'refusing sensitive path');
    return real;
  }

  const routes = {
    'GET /api/state': async () => state(),
    'GET /api/log': async (req, url) => tailLog(Number(url.searchParams.get('n')) || 200),

    'POST /api/network': async (req, body) => {
      store.update(p => {
        if (typeof body.enabled === 'boolean') p.network.enabled = body.enabled;
        if (typeof body.lan_default === 'boolean') p.network.lan_default = body.lan_default;
      });
    },
    'POST /api/list': async (req, body) => {
      const { list, op } = body;
      if (!['allow', 'deny', 'temp'].includes(list) || !['add', 'remove'].includes(op)) throw httpErr(400, 'bad list/op');
      const h = validHost(body.host);
      store.update(p => {
        const n = p.network;
        if (list === 'temp') {
          n.temp = n.temp.filter(t => t.host !== h);
          if (op === 'add') n.temp.push({ host: h, expires: Date.now() + Math.max(1, Number(body.minutes) || 60) * 60_000 });
        } else {
          n[list] = n[list].filter(x => x !== h);
          if (op === 'add') {
            n[list].push(h);
            const other = list === 'allow' ? 'deny' : 'allow';
            n[other] = n[other].filter(x => x !== h);
          }
        }
      });
    },
    'POST /api/mcp': async (req, body) => {
      const { server: name, tool, enabled } = body;
      if (typeof enabled !== 'boolean' || typeof name !== 'string') throw httpErr(400, 'bad request');
      if (!store.get().mcp.servers[name]) throw httpErr(404, 'no such server');
      store.update(p => {
        const s = p.mcp.servers[name];
        if (tool !== undefined) { if (typeof tool !== 'string' || !tool) throw httpErr(400, 'bad tool'); (s.tools ||= {})[tool] = enabled; }
        else s.enabled = enabled;
      });
    },
    // Add or remove an upstream MCP server. New servers start disabled; their tools start off.
    'POST /api/mcp/servers': async (req, body) => {
      const name = String(body.name || '');
      if (!NAME_RE.test(name) || name.includes('__')) throw httpErr(400, 'bad name');
      if (body.op === 'remove') {
        if (!store.get().mcp.servers[name]) throw httpErr(404, 'no such server');
        store.update(p => { delete p.mcp.servers[name]; });
        return;
      }
      if (body.op !== 'add') throw httpErr(400, 'bad op');
      if (store.get().mcp.servers[name]) throw httpErr(409, 'server exists');
      const s = { enabled: false, tools: {} };
      if (typeof body.command === 'string' && body.command) {
        if (body.args !== undefined && !(Array.isArray(body.args) && body.args.every(a => typeof a === 'string'))) throw httpErr(400, 'bad args');
        Object.assign(s, { command: body.command, args: body.args || [] });
        if (typeof body.cwd === 'string') s.cwd = body.cwd;
      } else if (typeof body.url === 'string' && /^https?:\/\//.test(body.url)) s.url = body.url;
      else throw httpErr(400, 'command or url required');
      store.update(p => { p.mcp.servers[name] = s; });
    },
    'POST /api/mounts': async (req, body) => {
      const { op } = body;
      if (op === 'add') {
        const real = checkMountPath(body.host_path);
        const mode = body.mode || 'ro';
        if (!MODES.includes(mode)) throw httpErr(400, 'bad mode');
        const mounts = store.get().mounts;
        let name = String(body.name || path.basename(real)).toLowerCase().replace(/[^a-z0-9_-]/g, '-').replace(/^[-_]+/, '').slice(0, 40) || 'dir';
        if (!NAME_RE.test(name)) throw httpErr(400, 'bad name');
        if (mounts.some(m => m.name === name)) { let i = 2; while (mounts.some(m => m.name === `${name}-${i}`)) i++; name = `${name}-${i}`; }
        store.update(p => p.mounts.push({ name, host_path: real, mode }));
        return { name };
      }
      const name = String(body.name || '');
      if (!store.get().mounts.some(m => m.name === name)) throw httpErr(404, 'no such mount');
      if (op === 'remove') store.update(p => { p.mounts = p.mounts.filter(m => m.name !== name); });
      else if (op === 'mode') {
        if (!MODES.includes(body.mode)) throw httpErr(400, 'bad mode');
        store.update(p => { p.mounts.find(m => m.name === name).mode = body.mode; });
      } else throw httpErr(400, 'bad op');
    },
    'POST /api/decide': async (req, body) => {
      if (!proxy) throw httpErr(503, 'no proxy');
      if (!['allow', 'allow-temp', 'deny'].includes(body.action)) throw httpErr(400, 'bad action');
      if (!proxy.decide(String(body.id), body.action, { minutes: Number(body.minutes) || 60, remember: !!body.remember }))
        throw httpErr(404, 'no such pending request');
    },
  };

  function sse(req, res) {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
    res.write('retry: 2000\n\n');
    clients.add(res);
    const ping = setInterval(() => res.write(': ping\n\n'), 25_000);
    req.on('close', () => { clearInterval(ping); clients.delete(res); });
  }
  const broadcast = (event, data) => { const m = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`; for (const c of clients) c.write(m); };
  const onChange = policy => broadcast('policy', policy);
  const onLog = e => broadcast('log', e);
  const onPending = p => broadcast('pending', p);
  const onResolved = p => broadcast('resolved', p);

  async function handle(req, res) {
    const url = new URL(req.url, 'http://x');
    // DNS rebinding: Host must be a name we serve on.
    if (!okHosts.has(hostName(req.headers.host))) return send(res, 403, 'bad host');
    // CSRF: Origin, when present, must match Host; required on mutating requests from browsers.
    const origin = req.headers.origin;
    const bearer = /^Bearer (.+)$/.exec(req.headers.authorization || '')?.[1];
    if (origin !== undefined && origin !== `http://${req.headers.host}`) return send(res, 403, 'bad origin');
    if (req.method !== 'GET' && req.method !== 'HEAD' && origin === undefined && !bearer) return send(res, 403, 'origin required');

    const qtok = url.searchParams.get('token');
    if (qtok !== null) {
      if (!safeEq(qtok, token)) return send(res, 401, 'bad token');
      return send(res, 302, '', { location: url.pathname, 'set-cookie': `${COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=31536000` });
    }
    if (!safeEq(bearer, token) && !safeEq(cookieToken(req), token))
      return send(res, 401, 'open the link with ?token=… (see `cage status`)');

    const file = FILES[url.pathname];
    if (req.method === 'GET' && file) {
      return send(res, 200, fs.readFileSync(path.join(STATIC, file[0]), 'utf8'), {
        'content-type': file[1],
        'content-security-policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'",
        'x-frame-options': 'DENY', 'referrer-policy': 'no-referrer',
      });
    }
    if (req.method === 'GET' && url.pathname === '/api/events') return sse(req, res);
    const route = routes[`${req.method} ${url.pathname}`];
    if (!route) return send(res, 404, { error: 'not found' });
    try {
      if (req.method === 'POST' && !/^application\/json\b/.test(req.headers['content-type'] || '')) throw httpErr(415, 'json only');
      const out = req.method === 'POST' ? await route(req, await readJson(req)) : await route(req, url);
      send(res, 200, out ?? { ok: true, policy: store.get() });
    } catch (e) {
      send(res, e.status || 500, { error: e.status ? e.message : 'internal error' });
    }
  }

  return {
    get port() { return server?.address()?.port ?? port; },
    get url() { return `http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${this.port}/?token=${token}`; },
    get lanUrls() { return lan ? allowHosts.filter(h => h !== 'localhost').map(h => `http://${h}:${this.port}/?token=${token}`) : []; },
    async start() {
      server = http.createServer((req, res) => handle(req, res).catch(() => { if (!res.headersSent) send(res, 500, 'error'); }));
      await new Promise((res, rej) => { server.once('error', rej); server.listen(port, host, res); });
      store.on('change', onChange); store.on('log', onLog);
      proxy?.on?.('pending', onPending); proxy?.on?.('resolved', onResolved);
      return this;
    },
    async stop() {
      store.off('change', onChange); store.off('log', onLog);
      proxy?.off?.('pending', onPending); proxy?.off?.('resolved', onResolved);
      for (const c of clients) c.end();
      clients.clear();
      if (server) { server.closeAllConnections?.(); await new Promise(r => server.close(() => r())); server = null; }
    },
  };
}
