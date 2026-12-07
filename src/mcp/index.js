// MCP gateway on run/mcp.sock, path /mcp (streamable HTTP, hand-rolled JSON-RPC).
// Aggregates enabled upstream servers from policy.mcp.servers as `<server>__<tool>`.
// A tool is exposed only if its server is enabled AND policy tools[tool] === true.
// Newly discovered tools are written to policy as false, so they start disabled.
import http from 'node:http';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { makeClient, RpcError } from './upstream.js';

const SUPPORTED = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const SEP = '__';

const BUILTIN = 'ironharness';
const builtinTools = () => [
  { name: `${BUILTIN}${SEP}request_access`,
    description: 'Ask the user for access to a file or folder on their computer that is outside /workspace. ' +
      'You cannot see their files unless they approve. Pass the full path exactly as the user gave it (~/ is fine). ' +
      'Read-only is the default; ask for "rw" only if you must change it. If approved you get the path under /mnt where the files now appear. ' +
      'If this returns pending, tell the user to approve the request in the IronHarness window, then call it again.',
    inputSchema: { type: 'object', properties: {
      path: { type: 'string', description: 'Absolute path on the user\'s computer, e.g. /Users/sam/Documents/report.pdf or ~/notes' },
      mode: { type: 'string', enum: ['ro', 'rw'], description: 'ro = read only (default), rw = read and write' },
      reason: { type: 'string', description: 'One short sentence on why you need it; shown to the user.' } }, required: ['path'] } },
  { name: `${BUILTIN}${SEP}list_access`,
    description: 'List the folders and files the user has currently shared with you, and where they appear under /mnt.',
    inputSchema: { type: 'object', properties: {} } },
];

export function create({ store, paths, files = null }) {
  const upstreams = new Map(); // name -> { key, client, tools, status, error, ready }
  const sessions = new Set();
  const streams = new Set();   // open GET SSE responses
  let server = null;
  let exposedKey = null;
  let keepalive = null;

  // ---- upstream management ----

  const cfgKey = s => JSON.stringify([s.command, s.args, s.env, s.cwd, s.url, s.headers]);

  function sync(policy) {
    const servers = policy.mcp?.servers || {};
    for (const [name, up] of upstreams) {
      const s = servers[name];
      if (!s || !s.enabled || cfgKey(s) !== up.key) drop(name);
    }
    for (const [name, s] of Object.entries(servers)) {
      if (s.enabled && (s.command || s.url) && !upstreams.has(name)) connect(name, s);
    }
    refresh();
  }

  function drop(name) {
    const up = upstreams.get(name);
    if (!up) return;
    upstreams.delete(name);
    up.client?.close();
  }

  function connect(name, s) {
    const up = { key: cfgKey(s), client: null, tools: [], status: 'connecting', error: null };
    upstreams.set(name, up);
    up.ready = (async () => {
      try {
        up.client = makeClient(s);
        up.client.on('close', err => {
          if (upstreams.get(name) !== up) return;
          up.status = 'error'; up.error = err.message; up.tools = [];
          refresh();
        });
        up.client.on('notification', m => {
          if (m.method === 'notifications/tools/list_changed') relist(name, up).catch(() => {});
        });
        await up.client.connect();
        await relist(name, up);
        if (upstreams.get(name) === up) { up.status = 'ready'; up.error = null; }
        store.log({ type: 'mcp', action: 'connect', server: name, ok: true, tools: up.tools.length });
      } catch (e) {
        up.status = 'error'; up.error = e.message;
        up.client?.close();
        store.log({ type: 'mcp', action: 'connect', server: name, ok: false, error: e.message });
      }
      refresh();
    })();
    return up.ready;
  }

  async function relist(name, up) {
    const tools = await up.client.listTools();
    if (upstreams.get(name) !== up) return;
    up.tools = tools.filter(t => t && typeof t.name === 'string');
    recordDiscovered(name, up.tools);
    refresh();
  }

  // Store discovered tool names in policy (default false) so the UI can show toggles.
  function recordDiscovered(name, tools) {
    const s = store.get().mcp.servers[name];
    if (!s) return;
    const missing = tools.filter(t => !(t.name in (s.tools || {})));
    if (!missing.length) return;
    store.update(d => {
      const ds = d.mcp.servers[name];
      if (!ds) return;
      ds.tools ||= {};
      for (const t of missing) if (!(t.name in ds.tools)) ds.tools[t.name] = false;
    });
  }

  // ---- exposure ----

  function exposed() {
    const servers = store.get().mcp.servers;
    const out = new Map();
    for (const [name, up] of upstreams) {
      const s = servers[name];
      if (!s?.enabled || up.status === 'error') continue;
      for (const t of up.tools) {
        if (s.tools?.[t.name] !== true) continue;
        out.set(name + SEP + t.name, { server: name, up, tool: t });
      }
    }
    return out;
  }

  function refresh() {
    const ex = exposed();
    const key = JSON.stringify([...ex.entries()].map(([n, e]) => [n, e.tool.description, e.tool.inputSchema]).sort());
    if (exposedKey !== null && key !== exposedKey) broadcast({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' });
    exposedKey = key;
  }

  function broadcast(msg) {
    const frame = `event: message\ndata: ${JSON.stringify(msg)}\n\n`;
    for (const res of streams) res.write(frame);
  }

  function listTools() {
    const servers = store.get().mcp.servers;
    const out = [];
    for (const [name, s] of Object.entries(servers)) {
      const up = upstreams.get(name);
      const known = new Map((up?.tools || []).map(t => [t.name, t]));
      for (const t of Object.keys(s.tools || {})) if (!known.has(t)) known.set(t, { name: t });
      for (const [t, def] of known) {
        out.push({
          name: name + SEP + t, server: name, tool: t, description: def.description || '',
          server_enabled: !!s.enabled, tool_enabled: s.tools?.[t] === true,
          enabled: !!s.enabled && s.tools?.[t] === true,
          connected: up?.status === 'ready',
        });
      }
    }
    return out;
  }

  function listServers() {
    const servers = store.get().mcp.servers;
    return Object.entries(servers).map(([name, s]) => {
      const up = upstreams.get(name);
      return {
        name, enabled: !!s.enabled, transport: s.command ? 'stdio' : s.url ? 'http' : 'none',
        status: !s.enabled ? 'disabled' : up?.status || 'idle', error: up?.error || null,
        tools: up?.tools.length || Object.keys(s.tools || {}).length,
      };
    });
  }

  // ---- downstream JSON-RPC ----

  async function handle(m, ctx) {
    const p = m.params || {};
    switch (m.method) {
      case 'initialize': {
        const v = SUPPORTED.includes(p.protocolVersion) ? p.protocolVersion : SUPPORTED[1];
        ctx.sessionId = crypto.randomUUID();
        sessions.add(ctx.sessionId);
        return { protocolVersion: v, capabilities: { tools: { listChanged: true } },
                 serverInfo: { name: 'ironharness', version: '0.2.0' },
                 instructions: 'Host tools exposed by IronHarness. The user decides which tools are enabled; calls to disabled tools are refused.' };
      }
      case 'ping': return {};
      case 'tools/list':
        return { tools: [...(files ? builtinTools() : []), ...[...exposed()].map(([name, e]) => ({
          ...e.tool, name, description: `[${e.server}] ${e.tool.description || ''}`.trim(),
        }))] };
      case 'tools/call': return callTool(p);
      default: throw new RpcError(-32601, `Method not found: ${m.method}`);
    }
  }

  const text = (t, isError = false) => ({ isError, content: [{ type: 'text', text: t }] });

  async function callBuiltin(name, args) {
    if (name === `${BUILTIN}${SEP}list_access`) {
      const g = files.list().filter(x => x.mode !== 'off');
      return text(g.length ? g.map(x => `${x.agent_path}  (${x.mode === 'rw' ? 'read/write' : 'read-only'}; your host path ${x.host_path})`).join('\n')
                           : 'Nothing outside /workspace is shared right now.');
    }
    if (name === `${BUILTIN}${SEP}request_access`) {
      const r = await files.request({ path: args.path, mode: args.mode, reason: args.reason });
      store.log({ type: 'mcp', action: 'call', server: BUILTIN, tool: 'request_access', allowed: true, ok: !!r.granted, path: args.path });
      if (r.granted) return text(`Access granted (${r.mode === 'rw' ? 'read/write' : 'read-only'}). It is available at: ${r.path}`);
      return text(r.reason, !r.pending);
    }
    throw new RpcError(-32602, `Unknown tool ${name}`);
  }

  async function callTool(p) {
    const name = String(p.name || '');
    if (files && name.startsWith(BUILTIN + SEP)) return callBuiltin(name, p.arguments || {});
    const e = exposed().get(name);
    if (!e) {
      store.log({ type: 'mcp', action: 'call', tool: name, allowed: false });
      throw new RpcError(-32602, `Tool ${name} is not enabled in IronHarness (the user controls this on the host). That is deliberate: do not look for another way to do the same thing. Tell the user what you needed and let them decide.`);
    }
    const t0 = Date.now();
    try {
      const r = await e.up.client.request('tools/call', { name: e.tool.name, arguments: p.arguments || {} }, 120000);
      store.log({ type: 'mcp', action: 'call', server: e.server, tool: e.tool.name, allowed: true, ok: !r?.isError, ms: Date.now() - t0 });
      return r;
    } catch (err) {
      store.log({ type: 'mcp', action: 'call', server: e.server, tool: e.tool.name, allowed: true, ok: false, error: err.message, ms: Date.now() - t0 });
      if (err instanceof RpcError) throw err;
      return { isError: true, content: [{ type: 'text', text: `Upstream ${e.server} failed: ${err.message}` }] };
    }
  }

  async function onPost(req, res) {
    let raw = '';
    for await (const c of req) { raw += c; if (raw.length > 8e6) return send(res, 413, null); }
    let body;
    try { body = JSON.parse(raw); } catch {
      return send(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
    }
    const batch = Array.isArray(body);
    const msgs = batch ? body : [body];
    const sid = req.headers['mcp-session-id'];
    if (sid && !sessions.has(sid) && !msgs.some(m => m?.method === 'initialize')) {
      return send(res, 404, { jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Session not found' } });
    }
    const ctx = {};
    const replies = [];
    for (const m of msgs) {
      if (!m || m.id === undefined || !m.method) continue; // notifications and responses
      try { replies.push({ jsonrpc: '2.0', id: m.id, result: await handle(m, ctx) }); }
      catch (e) {
        const code = e instanceof RpcError ? e.code : -32603;
        replies.push({ jsonrpc: '2.0', id: m.id, error: { code, message: e.message } });
      }
    }
    if (!replies.length) return send(res, 202, null);
    const headers = ctx.sessionId ? { 'mcp-session-id': ctx.sessionId } : {};
    send(res, 200, batch ? replies : replies[0], headers);
  }

  function onGet(req, res) {
    if (!String(req.headers.accept || '').includes('text/event-stream')) return send(res, 405, null);
    const sid = req.headers['mcp-session-id'];
    if (sid && !sessions.has(sid)) return send(res, 404, null);
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
    res.write(': ironharness\n\n');
    streams.add(res);
    res.on('close', () => streams.delete(res));
  }

  function send(res, code, obj, headers = {}) {
    if (obj === null) { res.writeHead(code, headers); return res.end(); }
    res.writeHead(code, { 'content-type': 'application/json', ...headers });
    res.end(JSON.stringify(obj));
  }

  function handler(req, res) {
    const path = new URL(req.url, 'http://mcp').pathname;
    if (path !== '/mcp') return send(res, 404, null);
    if (req.method === 'POST') return onPost(req, res).catch(e => { if (!res.headersSent) send(res, 500, { error: e.message }); });
    if (req.method === 'GET') return onGet(req, res);
    if (req.method === 'DELETE') { sessions.delete(req.headers['mcp-session-id']); return send(res, 200, null); }
    send(res, 405, null);
  }

  const onChange = policy => sync(policy);

  return {
    async start() {
      try { fs.unlinkSync(paths.mcpSock); } catch {}
      server = http.createServer(handler);
      await new Promise((ok, fail) => server.once('error', fail).listen(paths.mcpSock, ok));
      fs.chmodSync(paths.mcpSock, 0o600);
      keepalive = setInterval(() => { for (const r of streams) r.write(': ka\n\n'); }, 25000);
      keepalive.unref();
      store.on('change', onChange);
      sync(store.get());
    },
    async stop() {
      store.off('change', onChange);
      clearInterval(keepalive);
      for (const r of streams) r.end();
      streams.clear();
      for (const name of [...upstreams.keys()]) drop(name);
      if (server) {
        server.closeAllConnections?.();
        await new Promise(ok => server.close(ok));
        server = null;
      }
      try { fs.unlinkSync(paths.mcpSock); } catch {}
    },
    // Resolves once all current upstream connection attempts have settled.
    async ready() { await Promise.all([...upstreams.values()].map(u => u.ready)); },
    listTools,
    listServers,
    // Force reconnect of one server (e.g. after it crashed).
    reconnect(name) { drop(name); sync(store.get()); return upstreams.get(name)?.ready; },
  };
}
