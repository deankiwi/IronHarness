// Mock OpenAI-compatible chat completions server on run/model.sock.
// Obviously fake (model `ironharness-mock`). Scriptable so tests/demos can drive tool calls:
//   /tool <name> <json-args>   call a tool (several lines = several calls)
//   /tools                     list the tools pi offered
//   /system                    print the system prompt pi sent
// After a tool result it summarises it. An optional script file adds rules:
//   [{ "match": "regex", "reply": "text" } | { "match": "regex", "tool": { "name": "bash", "arguments": {...} } }]
// The script is read from opts.script, $IRONHARNESS_MODEL_SCRIPT or <home>/model-script.json, on every request.
import http from 'node:http';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { PROVIDERS, getKey } from '../core/secrets.js';

export const MODEL_ID = 'ironharness-mock';

export function create({ store, paths, script } = {}) {
  let server = null;
  const scriptPath = script || process.env.IRONHARNESS_MODEL_SCRIPT || (paths.home + '/model-script.json');

  function loadScript() {
    try { const s = JSON.parse(fs.readFileSync(scriptPath, 'utf8')); return Array.isArray(s) ? s : (s.rules || []); }
    catch { return []; }
  }

  // Forward to a real provider. The API key is added here, on the host; the container never sees it,
  // and the model id is pinned to what the user chose so the agent can't pick a pricier one.
  async function forward(req, res, cfg, url) {
    const prov = PROVIDERS[cfg.provider];
    const base = (cfg.base_url || prov?.base || '').replace(/\/+$/, '');
    if (!base) return json(res, 502, { error: { message: 'no base_url configured for the model provider' } });
    const key = getKey(paths, cfg.provider);
    if (!key && !prov?.keyless) return json(res, 401, { error: { message: `IronHarness has no API key for ${cfg.provider}. On the host run: ironharness model key ${cfg.provider}` } });
    const chunks = [];
    let size = 0;
    for await (const c of req) { size += c.length; if (size > 64e6) return json(res, 413, { error: { message: 'request too large' } }); chunks.push(c); }
    let body = Buffer.concat(chunks);
    if (req.method === 'POST' && body.length) {
      try { const b = JSON.parse(body); if (cfg.id) b.model = cfg.id; body = Buffer.from(JSON.stringify(b)); } catch {}
    }
    const target = base + url.pathname.replace(/^\/v1/, '') + url.search;
    const headers = { 'content-type': req.headers['content-type'] || 'application/json', accept: req.headers.accept || '*/*' };
    if (key) { headers.authorization = `Bearer ${key}`; if (prov?.auth === 'anthropic') { headers['x-api-key'] = key; headers['anthropic-version'] = '2023-06-01'; } }
    const t0 = Date.now();
    try {
      const up = await fetch(target, { method: req.method, headers, body: req.method === 'GET' ? undefined : body });
      res.writeHead(up.status, { 'content-type': up.headers.get('content-type') || 'application/json', 'cache-control': 'no-cache' });
      store?.log?.({ type: 'model', provider: cfg.provider, model: cfg.id, status: up.status, bytes_out: body.length, ms: Date.now() - t0 });
      if (up.body) { for await (const c of up.body) { if (!res.write(c)) await new Promise(r => res.once('drain', r)); } }
      res.end();
    } catch (e) {
      store?.log?.({ type: 'model', provider: cfg.provider, model: cfg.id, error: e.message });
      if (!res.headersSent) json(res, 502, { error: { message: `model provider unreachable: ${e.message}` } }); else res.end();
    }
  }

  function handler(req, res) {
    const url = new URL(req.url, 'http://model');
    const cfg = store?.get?.().model;
    if (cfg && cfg.provider !== 'mock') {
      if (req.method === 'GET' && /\/models$/.test(url.pathname)) return json(res, 200, { object: 'list', data: [{ id: cfg.id, object: 'model', owned_by: cfg.provider }] });
      return forward(req, res, cfg, url).catch(() => { if (!res.headersSent) json(res, 500, { error: { message: 'internal error' } }); else res.end(); });
    }
    if (req.method === 'GET' && /\/models$/.test(url.pathname)) {
      return json(res, 200, { object: 'list', data: [{ id: MODEL_ID, object: 'model', owned_by: 'ironharness' }] });
    }
    if (req.method !== 'POST' || !/\/chat\/completions$/.test(url.pathname)) return json(res, 404, { error: { message: 'not found' } });
    let raw = '';
    req.on('data', c => { raw += c; if (raw.length > 32e6) req.destroy(); });
    req.on('end', () => {
      let body;
      try { body = JSON.parse(raw || '{}'); } catch { return json(res, 400, { error: { message: 'bad json' } }); }
      const out = respond(body, loadScript());
      store?.log?.({ type: 'model', tool_calls: out.tool_calls.map(t => t.function.name), chars: out.content.length });
      if (body.stream) stream(res, body, out); else whole(res, body, out);
    });
  }

  return {
    async start() {
      try { fs.unlinkSync(paths.modelSock); } catch {}
      server = http.createServer(handler);
      await new Promise((ok, fail) => server.once('error', fail).listen(paths.modelSock, ok));
      fs.chmodSync(paths.modelSock, 0o600);
    },
    async stop() {
      if (!server) return;
      server.closeAllConnections?.();
      await new Promise(ok => server.close(ok));
      server = null;
      try { fs.unlinkSync(paths.modelSock); } catch {}
    },
    respond: (body) => respond(body, loadScript()),
  };
}

// ---- behaviour ----

function text(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map(p => (typeof p === 'string' ? p : p?.text || '')).join('');
  return '';
}

function resolveTool(name, offered) {
  if (!offered.length || offered.includes(name)) return name;
  // `/tool mcp__demo__echo` should hit `mcp__cage__demo__echo` (gateway prefix).
  const bare = name.replace(/^mcp__/, '');
  return offered.find(t => t.endsWith('__' + bare)) || offered.find(t => t.endsWith(bare)) || name;
}

function call(name, args) {
  return { id: 'call_' + crypto.randomBytes(6).toString('hex'), type: 'function',
           function: { name, arguments: typeof args === 'string' ? args : JSON.stringify(args ?? {}) } };
}

export function respond(body, rules = []) {
  const msgs = body.messages || [];
  const offered = (body.tools || []).map(t => t.function?.name || t.name).filter(Boolean);
  const last = msgs[msgs.length - 1];

  // Summarise tool results (all trailing tool messages).
  if (last?.role === 'tool') {
    const results = [];
    for (let i = msgs.length - 1; i >= 0 && msgs[i].role === 'tool'; i--) results.unshift(msgs[i]);
    const names = {};
    for (const m of msgs) for (const tc of m.tool_calls || []) names[tc.id] = tc.function?.name;
    const lines = results.map(r => {
      const t = text(r.content).replace(/\s+/g, ' ').trim();
      return `- ${names[r.tool_call_id] || 'tool'}: ${t.length > 300 ? t.slice(0, 300) + '…' : t || '(empty)'}`;
    });
    return { content: `[ironharness-mock] Tool result${results.length > 1 ? 's' : ''}:\n${lines.join('\n')}`, tool_calls: [] };
  }

  const lastUser = [...msgs].reverse().find(m => m.role === 'user');
  const said = text(lastUser?.content).trim();

  for (const r of rules) {
    let re; try { re = new RegExp(r.match, 'i'); } catch { continue; }
    if (!re.test(said)) continue;
    if (r.tool) return { content: r.reply || '', tool_calls: [call(resolveTool(r.tool.name, offered), r.tool.arguments)] };
    return { content: String(r.reply ?? ''), tool_calls: [] };
  }

  const calls = [];
  for (const line of said.split('\n')) {
    const m = line.trim().match(/^\/tool\s+(\S+)\s*(.*)$/);
    if (!m) continue;
    let args = m[2].trim() || '{}';
    try { JSON.parse(args); } catch { args = JSON.stringify({ input: args }); }
    calls.push(call(resolveTool(m[1], offered), args));
  }
  if (calls.length) return { content: '', tool_calls: calls };

  if (/^\/system\b/.test(said)) {
    const sys = msgs.filter(m => m.role === 'system' || m.role === 'developer').map(m => text(m.content)).join('\n---\n');
    return { content: `[ironharness-mock] System prompt (${sys.length} chars):\n${sys.slice(0, 6000)}`, tool_calls: [] };
  }
  if (/^\/tools\b/.test(said)) {
    return { content: `[ironharness-mock] Tools offered (${offered.length}): ${offered.join(', ') || 'none'}`, tool_calls: [] };
  }
  const echo = said.length > 500 ? said.slice(0, 500) + '…' : said;
  return {
    content: `[ironharness-mock] Got it: "${echo}". I'm a fake model; send \`/tool <name> {json}\` to make me call a tool, or \`/tools\` to list them.`,
    tool_calls: [],
  };
}

// ---- wire format ----

function json(res, code, obj) {
  res.writeHead(code, { 'content-type': 'application/json' });
  res.end(JSON.stringify(obj));
}

const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };

function whole(res, body, out) {
  const message = { role: 'assistant', content: out.content || null };
  if (out.tool_calls.length) message.tool_calls = out.tool_calls;
  json(res, 200, {
    id: 'chatcmpl-ih', object: 'chat.completion', created: Math.floor(Date.now() / 1000), model: MODEL_ID,
    choices: [{ index: 0, message, finish_reason: out.tool_calls.length ? 'tool_calls' : 'stop' }], usage,
  });
}

function stream(res, body, out) {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  const base = { id: 'chatcmpl-ih', object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: MODEL_ID };
  const send = (delta, finish = null) => res.write('data: ' + JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason: finish }] }) + '\n\n');
  send({ role: 'assistant', content: '' });
  // Stream content in a few chunks so clients exercise their delta handling.
  for (const piece of out.content.match(/[\s\S]{1,40}/g) || []) send({ content: piece });
  out.tool_calls.forEach((tc, index) => {
    send({ tool_calls: [{ index, id: tc.id, type: 'function', function: { name: tc.function.name, arguments: '' } }] });
    send({ tool_calls: [{ index, function: { arguments: tc.function.arguments } }] });
  });
  send({}, out.tool_calls.length ? 'tool_calls' : 'stop');
  res.write('data: ' + JSON.stringify({ ...base, choices: [], usage }) + '\n\n');
  res.end('data: [DONE]\n\n');
}
