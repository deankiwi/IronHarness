// Web UI + JSON API (127.0.0.1:7070 by default). Token auth via cookie (set from ?token=) or
// "Authorization: Bearer". Host/Origin checks block CSRF and DNS rebinding. The CLI uses the same API,
// so the daemon is the single writer of policy.json.
import http from 'node:http';
import fs from 'node:fs';
import { execFile } from 'node:child_process';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { PROVIDERS, keySource, setKey, clearKey } from '../core/secrets.js';
import { cleanPath } from '../files/index.js';
import { VOICE_PROVIDERS } from '../voice/index.js';

const STATIC = path.join(path.dirname(fileURLToPath(import.meta.url)), 'static');
const FILES = {
  '/': ['index.html', 'text/html; charset=utf-8'], '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'], '/favicon.svg': ['favicon.svg', 'image/svg+xml'],
};
const HOST_RE = /^(\*\.)?([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
const IP_RE = /^[0-9a-f:.]+$/;
const NAME_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const COOKIE = 'ih_token';

const httpErr = (status, msg) => Object.assign(new Error(msg), { status });

function validHost(h) {
  h = String(h || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/[/:?#].*$/, '').replace(/\.$/, '');
  if (!h || h.length > 253 || !(HOST_RE.test(h) || IP_RE.test(h))) throw httpErr(400, 'that does not look like a host name');
  return h;
}

// lan: bind 0.0.0.0 and also accept allowHosts (this machine's names/IPs) as Host/Origin.
export function create({ store, paths, proxy, files, mcp, ctx = {}, port, host, lan = false, allowHosts = [] } = {}) {
  host = host || (lan ? '0.0.0.0' : '127.0.0.1');
  paths = paths || store.paths;
  port = port ?? (process.env.IRONHARNESS_UI_PORT !== undefined ? Number(process.env.IRONHARNESS_UI_PORT) : 7070);
  const token = store.token();
  const okHosts = new Set(['127.0.0.1', 'localhost', '[::1]', host, ...allowHosts.map(h => String(h).toLowerCase())]);
  okHosts.delete('0.0.0.0');
  const clients = new Set();
  const recentAlerts = [];
  let server = null;

  const safeEq = (a, b) => typeof a === 'string' && typeof b === 'string' && a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
  const cookieToken = req => (req.headers.cookie || '').split(/;\s*/).map(c => c.split('=')).find(([k]) => k === COOKIE)?.[1];
  const hostName = h => String(h || '').replace(/:\d+$/, '').toLowerCase();
  const isLocal = req => ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress);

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
    const lines = txt.trimEnd().split('\n').slice(-Math.min(2000, Math.max(1, n)));
    return lines.flatMap(l => { try { return [JSON.parse(l)]; } catch { return []; } });
  }

  async function state() {
    const policy = store.get();
    const m = policy.model;
    return {
      policy,
      grants: files?.list() || [],
      requests: files?.listRequests() || [],
      pending: proxy?.listPending?.() || [],
      uploads: proxy?.uploadStats?.() || [],
      budgetHits: proxy?.listBudgetHits?.() || [],
      tools: mcp?.listTools ? await Promise.resolve(mcp.listTools()).catch(() => null) : null,
      servers: mcp?.listServers?.() || [],
      agents: ctx.agents ? await ctx.agents().catch(() => []) : [],
      docker: ctx.dockerStatus ? await ctx.dockerStatus().catch(() => null) : null,
      model: { ...m, key: keySource(paths, m.provider), providers: Object.fromEntries(Object.entries(PROVIDERS).map(([k, v]) => [k, { label: v.label, id: v.id, keyless: !!v.keyless, base: v.base }])) },
      voice: { ...policy.voice, key_combo: policy.voice.key, apikey: keySource(paths, policy.voice.provider), providers: Object.fromEntries(Object.entries(VOICE_PROVIDERS).map(([k, v]) => [k, v.label])) },
      alerts: recentAlerts.slice(-20),
      info: { home: paths.home, platform: process.platform, version: '0.2.0' },
    };
  }

  function pickNative(kind) {
    return new Promise((resolve, reject) => {
      if (process.platform !== 'darwin') return reject(httpErr(501, 'the native picker is only available on macOS; paste a path instead'));
      const script = kind === 'dir'
        ? 'POSIX path of (choose folder with prompt "Share a folder with the agent")'
        : 'POSIX path of (choose file with prompt "Share a file with the agent")';
      execFile('osascript', ['-e', 'tell application "System Events" to activate', '-e', script], { timeout: 300_000 }, (err, stdout) => {
        if (err) return reject(httpErr(err.killed ? 408 : 400, /-128/.test(String(err.stderr || err.message)) ? 'cancelled' : 'picker failed'));
        resolve({ path: stdout.trim().replace(/\/$/, '') || '/' });
      });
    });
  }

  const routes = {
    'GET /api/state': async () => state(),
    'GET /api/log': async (req, url) => tailLog(Number(url.searchParams.get('n')) || 300),

    // ---- network ----
    'POST /api/network': async (req, body) => {
      store.update(p => {
        if (typeof body.enabled === 'boolean') p.network.enabled = body.enabled;
        if (typeof body.lan_default === 'boolean') p.network.lan_default = body.lan_default;
        if (body.upload_kb !== undefined) p.network.upload_kb = Math.max(0, Number(body.upload_kb) || 0);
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
    'POST /api/decide': async (req, body) => {
      if (!proxy) throw httpErr(503, 'no proxy');
      if (!['allow', 'allow-temp', 'deny'].includes(body.action)) throw httpErr(400, 'bad action');
      if (!proxy.decide(String(body.id), body.action, { minutes: Number(body.minutes) || 60, remember: !!body.remember }))
        throw httpErr(404, 'that request is no longer pending');
    },
    'POST /api/budget': async (req, body) => {
      if (!proxy) throw httpErr(503, 'no proxy');
      proxy.raiseBudget(validHost(body.host), Number(body.kb) || 10240);
    },

    // ---- files ----
    'POST /api/grants': async (req, body) => {
      if (!files) throw httpErr(503, 'files not available');
      const { op } = body;
      try {
        if (op === 'add') {
          const g = files.add({ host_path: cleanPath(body.host_path), mode: body.mode || 'ro', name: body.name, minutes: Number(body.minutes) || undefined });
          await files.settled();
          return { grant: files.list().find(x => x.id === g.id) };
        }
        if (op === 'check') { const c = files.check(body.host_path); return { ok: true, ...c }; }
        if (op === 'mode') { files.setMode(String(body.id), body.mode); await files.settled(); return; }
        if (op === 'expiry') { files.setExpiry(String(body.id), Number(body.minutes) || null); return; }
        if (op === 'remove') { files.remove(String(body.id)); await files.settled(); return; }
      } catch (e) { throw httpErr(e.status || 400, e.message); }
      throw httpErr(400, 'bad op');
    },
    'POST /api/request': async (req, body) => {
      if (!files) throw httpErr(503, 'files not available');
      const ok = await files.decide(String(body.id), body.action === 'deny' ? 'deny' : 'allow', { mode: body.mode, minutes: Number(body.minutes) || undefined });
      if (!ok) throw httpErr(404, 'that request is no longer pending');
    },
    'POST /api/pick': async (req, body) => {
      if (!isLocal(req)) throw httpErr(403, 'the picker only opens on the machine running IronHarness');
      return pickNative(body.kind === 'dir' ? 'dir' : 'file');
    },

    // ---- tools ----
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
      if (!NAME_RE.test(name) || name.includes('__')) throw httpErr(400, 'bad name (lowercase letters, digits, - and _)');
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

    // ---- model ----
    'POST /api/model': async (req, body) => {
      const provider = String(body.provider || '');
      if (!PROVIDERS[provider]) throw httpErr(400, 'unknown provider');
      const id = String(body.id || PROVIDERS[provider].id || '').trim();
      if (provider !== 'mock' && !id) throw httpErr(400, 'model id required');
      let base = body.base_url ? String(body.base_url).trim() : null;
      if (base && !/^https?:\/\//.test(base)) throw httpErr(400, 'base_url must start with http(s)://');
      if (provider === 'custom' && !base) throw httpErr(400, 'custom provider needs a base_url');
      store.update(p => { p.model = { provider, id: provider === 'mock' ? 'ironharness-mock' : id, base_url: provider === 'custom' || provider === 'ollama' ? base : null }; });
      store.log({ type: 'model', action: 'configure', provider, model: id });
    },
    'POST /api/model/key': async (req, body) => {
      const provider = String(body.provider || '');
      if (!PROVIDERS[provider] || PROVIDERS[provider].keyless) throw httpErr(400, 'that provider does not use a key');
      if (body.clear) { clearKey(paths, provider); store.log({ type: 'model', action: 'key-cleared', provider }); return { source: null }; }
      const key = String(body.key || '').trim();
      if (key.length < 8) throw httpErr(400, 'that does not look like an API key');
      const where = setKey(paths, provider, key);
      store.log({ type: 'model', action: 'key-set', provider, where });
      return { source: where };
    },

    // ---- voice ----
    'POST /api/voice': async (req, body) => {
      const cur = store.get().voice;
      const next = { ...cur };
      if (body.enabled !== undefined) next.enabled = !!body.enabled;
      if (body.provider !== undefined) {
        if (!VOICE_PROVIDERS[body.provider]) throw httpErr(400, 'unknown voice provider');
        next.provider = body.provider;
        next.model = String(body.model || VOICE_PROVIDERS[body.provider].model || '').trim();
        next.base_url = body.base_url ? String(body.base_url).trim() : null;
        next.command = body.command ? String(body.command).trim().slice(0, 500) : null;
        next.language = body.language ? String(body.language).trim().slice(0, 8) : null;
        if (next.base_url && !/^https?:\/\//.test(next.base_url)) throw httpErr(400, 'base_url must start with http(s)://');
        if (next.provider === 'custom' && !next.base_url) throw httpErr(400, 'custom needs a base_url');
        if (next.provider === 'command' && !next.command) throw httpErr(400, 'enter the command to run');
        if (next.provider !== 'command' && !next.model) throw httpErr(400, 'model required');
      }
      if (body.key !== undefined) {
        if (!/^(ctrl|alt|shift)(\+(ctrl|alt|shift))*\+[a-z0-9\\\/\[\]\-,.;']$/i.test(String(body.key))) throw httpErr(400, 'use a key like ctrl+n');
        next.key = String(body.key).toLowerCase();
      }
      store.update(p => { p.voice = next; });
      store.log({ type: 'voice', action: next.enabled ? 'configure-on' : 'configure-off', provider: next.provider });
    },

    // ---- agent ----
    'POST /api/agent/stop': async () => { const n = ctx.stopAgents ? await ctx.stopAgents() : 0; store.log({ type: 'agent', action: 'stop', count: n }); return { stopped: n }; },
    // Panic button: network off, every share off, agent stopped.
    'POST /api/panic': async () => {
      store.update(p => { p.network.enabled = false; for (const g of p.grants) g.mode = 'off'; });
      const n = ctx.stopAgents ? await ctx.stopAgents() : 0;
      store.log({ type: 'agent', action: 'panic', stopped: n });
      return { stopped: n };
    },
  };

  function sse(req, res) {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
    res.write('retry: 2000\n\nevent: hello\ndata: {}\n\n');
    clients.add(res);
    const ping = setInterval(() => res.write(': ping\n\n'), 25_000);
    req.on('close', () => { clearInterval(ping); clients.delete(res); });
  }
  const broadcast = (event, data) => { const m = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`; for (const c of clients) c.write(m); };
  const listeners = [];
  const on = (emitter, name, fn) => { if (!emitter?.on) return; emitter.on(name, fn); listeners.push(() => emitter.off(name, fn)); };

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
      return send(res, 401, 'Open the link printed by `ironharness ui` (it contains ?token=…).');

    const file = FILES[url.pathname];
    if (req.method === 'GET' && file) {
      return send(res, 200, fs.readFileSync(path.join(STATIC, file[0]), 'utf8'), {
        'content-type': file[1],
        'content-security-policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'",
        'x-frame-options': 'DENY', 'referrer-policy': 'no-referrer',
      });
    }
    if (req.method === 'GET' && url.pathname === '/api/events') return sse(req, res);
    const route = routes[`${req.method} ${url.pathname}`];
    if (!route) return send(res, 404, { error: 'not found' });
    try {
      if (req.method === 'POST' && !/^application\/json\b/.test(req.headers['content-type'] || '')) throw httpErr(415, 'json only');
      const out = req.method === 'POST' ? await route(req, await readJson(req)) : await route(req, url);
      send(res, 200, out ?? { ok: true });
    } catch (e) {
      if (!e.status) console.error(`ui: ${req.method} ${url.pathname}:`, e);
      send(res, e.status || 500, { error: e.status ? e.message : 'internal error' });
    }
  }

  return {
    get port() { return server?.address()?.port ?? port; },
    get url() { return `http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${this.port}/?token=${token}`; },
    get lanUrls() { return lan ? allowHosts.filter(h => h.includes('.')).map(h => `http://${h}:${this.port}/?token=${token}`) : []; },
    broadcast,
    async start() {
      server = http.createServer((req, res) => handle(req, res).catch(() => { if (!res.headersSent) send(res, 500, 'error'); }));
      await new Promise((res, rej) => { server.once('error', rej); server.listen(port, host, res); });
      on(store, 'change', () => broadcast('change', {}));
      on(store, 'log', e => broadcast('log', e));
      on(proxy, 'pending', p => broadcast('pending', p));
      on(proxy, 'resolved', p => broadcast('resolved', p));
      on(proxy, 'alert', a => { recentAlerts.push({ ...a, ts: Date.now() }); broadcast('alert', a); });
      on(files, 'request', r => broadcast('request', r));
      on(files, 'resolved', r => broadcast('resolved', r));
      return this;
    },
    async stop() {
      for (const off of listeners.splice(0)) off();
      for (const c of clients) c.end();
      clients.clear();
      if (server) { server.closeAllConnections?.(); await new Promise(r => server.close(() => r())); server = null; }
    },
  };
}
