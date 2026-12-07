// Minimal hand-rolled MCP clients for upstream servers: stdio (newline-delimited JSON-RPC)
// and streamable HTTP (POST, JSON or SSE replies). No SDK dependency.
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import readline from 'node:readline';

export const PROTOCOL_VERSION = '2025-06-18';
const CLIENT_INFO = { name: 'ironharness-gateway', version: '0.1.0' };

export class RpcError extends Error {
  constructor(code, message, data) { super(message); this.code = code; this.data = data; }
}

class Base extends EventEmitter {
  constructor(cfg) { super(); this.cfg = cfg; this.nextId = 1; this.closed = false; }
  async handshake(timeoutMs = 15000) {
    const init = await this.request('initialize', {
      protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: CLIENT_INFO,
    }, timeoutMs);
    this.protocolVersion = init?.protocolVersion || PROTOCOL_VERSION;
    this.serverInfo = init?.serverInfo;
    await this.notify('notifications/initialized');
    return init;
  }
  async listTools(timeoutMs = 15000) {
    const tools = [];
    let cursor;
    do {
      const r = await this.request('tools/list', cursor ? { cursor } : {}, timeoutMs);
      tools.push(...(r?.tools || []));
      cursor = r?.nextCursor;
    } while (cursor);
    return tools;
  }
  // Server-to-client requests: answer the harmless ones.
  answerServerRequest(m) {
    if (m.method === 'ping') return { result: {} };
    if (m.method === 'roots/list') return { result: { roots: [] } };
    return { error: { code: -32601, message: `IronHarness gateway does not support ${m.method}` } };
  }
  dispatch(m) {
    if (m.method && m.id !== undefined) return this.reply(m.id, this.answerServerRequest(m));
    if (m.method) return this.emit('notification', m);
    this.emit('response', m);
  }
}

export class StdioClient extends Base {
  constructor(cfg) {
    super(cfg);
    this.pending = new Map();
    this.stderr = '';
  }
  connect() {
    const { command, args = [], env = {}, cwd } = this.cfg;
    this.proc = spawn(command, args, { cwd, env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
    this.proc.stderr.on('data', d => { this.stderr = (this.stderr + d).slice(-4000); });
    this.proc.stdin.on('error', () => {});
    readline.createInterface({ input: this.proc.stdout }).on('line', line => {
      let m; try { m = JSON.parse(line); } catch { return; }
      if (m.id !== undefined && !m.method && this.pending.has(m.id)) {
        const p = this.pending.get(m.id); this.pending.delete(m.id);
        m.error ? p.reject(new RpcError(m.error.code, m.error.message, m.error.data)) : p.resolve(m.result);
      } else this.dispatch(m);
    });
    const dead = (why) => {
      if (this.closed) return;
      this.closed = true;
      const err = new Error(`${why}${this.stderr ? ': ' + this.stderr.trim().split('\n').slice(-3).join(' | ') : ''}`);
      for (const p of this.pending.values()) p.reject(err);
      this.pending.clear();
      this.emit('close', err);
    };
    this.proc.on('error', e => dead(`spawn failed (${e.message})`));
    this.proc.on('exit', (code, sig) => dead(`exited (${sig || code})`));
    return this.handshake();
  }
  write(obj) {
    if (this.closed) throw new Error('upstream closed');
    this.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\n');
  }
  request(method, params, timeoutMs = 60000) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => { this.pending.delete(id); reject(new Error(`${method} timed out`)); }, timeoutMs);
      this.pending.set(id, { resolve: v => { clearTimeout(t); resolve(v); }, reject: e => { clearTimeout(t); reject(e); } });
      try { this.write({ id, method, params }); } catch (e) { this.pending.delete(id); clearTimeout(t); reject(e); }
    });
  }
  async notify(method, params) { this.write(params ? { method, params } : { method }); }
  reply(id, body) { try { this.write({ id, ...body }); } catch {} }
  close() {
    if (!this.proc) return;
    const p = this.proc;
    this.closed = true;
    try { p.stdin.end(); } catch {}
    const k = setTimeout(() => { try { p.kill('SIGKILL'); } catch {} }, 2000);
    k.unref();
    p.once('exit', () => clearTimeout(k));
    try { p.kill('SIGTERM'); } catch {}
  }
}

export class HttpClient extends Base {
  connect() { return this.handshake(); }
  async post(obj, timeoutMs) {
    const headers = {
      'content-type': 'application/json', accept: 'application/json, text/event-stream',
      ...(this.cfg.headers || {}),
    };
    if (this.sessionId) headers['mcp-session-id'] = this.sessionId;
    if (this.protocolVersion) headers['mcp-protocol-version'] = this.protocolVersion;
    const res = await fetch(this.cfg.url, {
      method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', ...obj }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const sid = res.headers.get('mcp-session-id');
    if (sid) this.sessionId = sid;
    if (res.status === 202 || obj.id === undefined) { await res.body?.cancel(); return null; }
    if (!res.ok) throw new Error(`HTTP ${res.status} from upstream`);
    const ct = res.headers.get('content-type') || '';
    if (ct.includes('text/event-stream')) {
      const text = await res.text();
      let found = null;
      for (const ev of text.split(/\r?\n\r?\n/)) {
        const data = ev.split(/\r?\n/).filter(l => l.startsWith('data:')).map(l => l.slice(5).replace(/^ /, '')).join('\n');
        if (!data) continue;
        let m; try { m = JSON.parse(data); } catch { continue; }
        if (m.id === obj.id && !m.method) found = m; else this.dispatch(m);
      }
      if (!found) throw new Error('no response in upstream event stream');
      return found;
    }
    return res.json();
  }
  async request(method, params, timeoutMs = 60000) {
    const m = await this.post({ id: this.nextId++, method, params }, timeoutMs);
    if (m.error) throw new RpcError(m.error.code, m.error.message, m.error.data);
    return m.result;
  }
  async notify(method, params) { await this.post(params ? { method, params } : { method }, 15000); }
  reply(id, body) { this.post({ id, ...body }, 15000).catch(() => {}); }
  close() {
    this.closed = true;
    if (this.sessionId) fetch(this.cfg.url, { method: 'DELETE', headers: { 'mcp-session-id': this.sessionId } }).catch(() => {});
  }
}

export function makeClient(cfg) {
  if (cfg.command) return new StdioClient(cfg);
  if (cfg.url) return new HttpClient(cfg);
  throw new Error('server needs `command` or `url`');
}
