// MCP servers you approved. IronHarness runs them on your Mac, outside the sandbox, so their
// tokens never reach the agent; the agent only gets their tools, and each call can ask you first.
//
// A server is written anywhere (often by the agent, in a project). Installing it takes a snapshot
// into ~/.ironharness/mcp/<name>/, which the agent can never be given, shows you that snapshot,
// and only then runs it. Later changes to the original change nothing until you review them too.
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';

export const MODES = ['ask', 'tell', 'allow'];
export const MODE_HELP = { ask: 'asks you before every call', tell: 'runs, and says so in the chat', allow: 'runs without asking or telling (still logged)' };
export const validName = n => /^[a-z0-9][a-z0-9_-]{0,31}$/i.test(n || '');
export const toolName = (server, tool) => `mcp__${server}__${tool}`.replace(/[^\w]/g, '_');

// ---------- the files of a server ----------

const SKIP = new Set(['.git', 'node_modules', '.venv', 'venv', '__pycache__', '.DS_Store', '.pytest_cache', '.mypy_cache', '.ruff_cache']);
// Secrets you used while building it stay behind; the installed copy gets them from the Keychain.
const skipped = n => SKIP.has(n) || (/^\.env(\.|$)/.test(n) && !/\.(example|sample|template)$/.test(n));
const MAX_FILES = 2000, MAX_BYTES = 50 * 1024 * 1024;

/** Files of a server folder, relative and sorted; links are listed apart and never followed. */
export function walk(dir) {
  const files = [], links = [];
  let bytes = 0;
  (function go(rel) {
    for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (skipped(e.name)) continue;
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isSymbolicLink()) links.push(r);
      else if (e.isDirectory()) go(r);
      else if (e.isFile()) {
        files.push(r);
        bytes += fs.statSync(path.join(dir, r)).size;
        if (files.length > MAX_FILES || bytes > MAX_BYTES) throw new Error(`${dir} is too big for an MCP server (over ${MAX_FILES} files or ${MAX_BYTES / 1024 / 1024} MB, not counting node_modules)`);
      }
    }
  })('');
  return { files, links, bytes };
}

/** One hash for a folder's files, to notice when the original has changed since you approved it. */
export function treeHash(dir) {
  const h = crypto.createHash('sha256');
  for (const f of walk(dir).files) h.update(f).update('\0').update(fs.readFileSync(path.join(dir, f))).update('\0');
  return h.digest('hex');
}

function copyTree(from, to) {
  const { files, links } = walk(from);
  fs.mkdirSync(to, { recursive: true, mode: 0o700 });
  for (const f of files) {
    fs.mkdirSync(path.dirname(path.join(to, f)), { recursive: true });
    fs.copyFileSync(path.join(from, f), path.join(to, f));
    fs.chmodSync(path.join(to, f), fs.statSync(path.join(from, f)).mode & 0o755);
  }
  return { files, links };
}

const IGNORED_ENV = new Set(['NODE_ENV', 'PATH', 'HOME', 'USER', 'PWD', 'TMPDIR', 'SHELL', 'LANG', 'DEBUG', 'CI', 'TERM', 'PORT', 'HOST', 'LOG_LEVEL', 'VERBOSE']);
const ENV_RE = /process\.env\.([A-Z][A-Z0-9_]*)|process\.env\[\s*['"]([A-Z][A-Z0-9_]*)['"]|\benv\(\s*['"]([A-Z][A-Z0-9_]*)['"]|os\.environ(?:\.get)?\s*[([]\s*['"]([A-Z][A-Z0-9_]*)['"]|os\.getenv\(\s*['"]([A-Z][A-Z0-9_]*)['"]|Deno\.env\.get\(\s*['"]([A-Z][A-Z0-9_]*)['"]/g;
export const looksSecret = name => /TOKEN|SECRET|KEY|PASSWORD|PASSWD|PASS\b|_PAT\b|CREDENTIAL|AUTH|COOKIE/i.test(name);

/** What a reviewer needs: its files, the environment variables it reads, and how it probably starts. */
export function describe(dir) {
  const { files, links, bytes } = walk(dir);
  const env = new Set();
  for (const f of files) {
    if (!/\.(m?[jt]s|cjs|py|go|rb|sh|json|toml)$/.test(f) || fs.statSync(path.join(dir, f)).size > 300_000) continue;
    for (const m of fs.readFileSync(path.join(dir, f), 'utf8').matchAll(ENV_RE)) {
      const v = m.slice(1).find(Boolean);
      if (!IGNORED_ENV.has(v)) env.add(v);
    }
  }
  return { files, links, bytes, env: [...env].sort(), command: guessCommand(dir, files) };
}

export function guessCommand(dir, files = walk(dir).files) {
  const pkg = (() => { try { return JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')); } catch { return null; } })();
  if (pkg) {
    const bin = typeof pkg.bin === 'string' ? pkg.bin : pkg.bin && Object.values(pkg.bin)[0];
    const start = /^node\s+(\S+)\s*$/.exec(pkg.scripts?.start || '')?.[1];
    const main = bin || start || pkg.main;
    if (main && files.includes(main.replace(/^\.\//, ''))) return ['node', main.replace(/^\.\//, '')];
  }
  for (const f of ['server.js', 'server.mjs', 'index.js', 'index.mjs', 'dist/index.js', 'build/index.js', 'src/index.js', 'src/server.js']) if (files.includes(f)) return ['node', f];
  for (const f of ['server.py', 'main.py', 'src/server.py']) {
    if (files.includes(f)) return files.includes('pyproject.toml') || files.includes('uv.lock') ? ['uv', 'run', f] : ['python3', f];
  }
  return null;
}

/** "node 'my server.js' --x" -> ['node', 'my server.js', '--x'] */
export function splitCommand(s) {
  const out = [];
  for (const m of String(s).matchAll(/"((?:\\.|[^"])*)"|'([^']*)'|(\S+)/g)) out.push(m[1] !== undefined ? m[1].replace(/\\(.)/g, '$1') : m[2] ?? m[3]);
  return out;
}
const showCommand = c => c.map(a => /[\s'"]/.test(a) ? `'${a.replace(/'/g, `'\\''`)}'` : a).join(' ');

/** Its npm packages, fetched fresh from the registry: what the agent put in node_modules is never used. */
function installDeps(dir) {
  let pkg;
  try { pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')); } catch { return null; }
  const deps = Object.keys(pkg.dependencies || {});
  if (!deps.length) return null;
  const how = fs.existsSync(path.join(dir, 'package-lock.json')) ? 'ci' : 'install';
  // --ignore-scripts: installing must not run anyone's code on your Mac.
  const r = spawnSync('npm', [how, '--ignore-scripts', '--omit=dev', '--no-audit', '--no-fund', '--loglevel=error'], { cwd: dir, encoding: 'utf8', timeout: 300_000 });
  if (r.status !== 0) throw new Error(`npm ${how} failed: ${(r.stderr || r.error?.message || '').trim().split('\n').slice(-3).join(' ')}`);
  return deps;
}

/** A readable diff of two snapshots (old installed copy, new one). */
export function changes(oldDir, newDir) {
  const a = new Set(fs.existsSync(oldDir) ? walk(oldDir).files : []), b = new Set(walk(newDir).files);
  const added = [...b].filter(f => !a.has(f)), removed = [...a].filter(f => !b.has(f));
  const changed = [...b].filter(f => a.has(f) && !fs.readFileSync(path.join(oldDir, f)).equals(fs.readFileSync(path.join(newDir, f))));
  const r = spawnSync('diff', ['-ruN', ...[...SKIP].flatMap(s => ['-x', s]), '-x', '.env', '-x', '.env.*', oldDir, newDir], { encoding: 'utf8', maxBuffer: 20 * 1024 * 1024 });
  const text = (r.stdout || '').split(oldDir).join('installed').split(newDir).join('new');
  return { added, removed, changed, text };
}

function contents(dir, files, limit = 300_000) {
  let out = '', left = limit;
  for (const f of files) {
    const buf = fs.readFileSync(path.join(dir, f));
    if (buf.includes(0)) { out += `\n===== ${f} (binary, ${buf.length} bytes) =====\n`; continue; }
    const text = buf.toString('utf8');
    out += `\n===== ${f} =====\n${text.slice(0, Math.max(0, left))}${text.length > left ? '\n… (cut here: the rest is in the installed copy)\n' : ''}`;
    left -= text.length;
  }
  return out.trimStart();
}

// ---------- secrets, in the macOS Keychain ----------

const SERVICE = 'ironharness-mcp';
const q = s => `"${String(s).replace(/(["\\])/g, '\\$1')}"`;

export const keychain = {
  // Through `security -i`, so the secret is never on a command line where `ps` could show it.
  set(account, value) {
    if (/[\r\n]/.test(value)) throw new Error('a secret can\'t contain a line break');
    const r = spawnSync('security', ['-i'], { input: `add-generic-password -U -a ${q(account)} -s ${SERVICE} -w ${q(value)}\n`, encoding: 'utf8' });
    if (r.status !== 0 || /error/i.test(r.stderr || '')) throw new Error(`could not save it to the Keychain: ${(r.stderr || r.error?.message || '').trim()}`);
  },
  get(account) {
    try { return execFileSync('security', ['find-generic-password', '-a', account, '-s', SERVICE, '-w'], { stdio: ['ignore', 'pipe', 'ignore'] }).toString().replace(/\n$/, ''); }
    catch { return null; }
  },
  delete(account) { spawnSync('security', ['delete-generic-password', '-a', account, '-s', SERVICE], { stdio: 'ignore' }); },
};
const account = (server, name) => `${server}/${name}`;

// ---------- talking to a server ----------

const PROTOCOL = '2025-06-18';
const CLIENT = { name: 'ironharness', version: '1' };

class Client extends EventEmitter {
  constructor() { super(); this.next = 1; this.closed = false; }
  async open() {
    const init = await this.request('initialize', { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: CLIENT }, 20_000);
    this.protocol = init?.protocolVersion || PROTOCOL;
    this.info = init?.serverInfo;
    this.instructions = init?.instructions;
    await this.notify('notifications/initialized');
    return this;
  }
  async tools() {
    const all = [];
    let cursor;
    do {
      const r = await this.request('tools/list', cursor ? { cursor } : {}, 20_000);
      all.push(...(r?.tools || []));
      cursor = r?.nextCursor;
    } while (cursor && all.length < 500);
    return all;
  }
  call(name, args, opts) { return this.request('tools/call', { name, arguments: args || {} }, opts?.timeoutMs ?? 120_000, opts?.signal); }
  // Requests from the server: answer the harmless ones, refuse the rest (sampling would spend your model).
  answer(m) {
    if (m.method === 'ping') return { result: {} };
    if (m.method === 'roots/list') return { result: { roots: [] } };
    return { error: { code: -32601, message: `IronHarness does not support ${m.method}` } };
  }
  dispatch(m) {
    if (m.method && m.id !== undefined) return this.reply(m.id, this.answer(m));
    if (m.method) return this.emit('notification', m);
  }
}

class StdioClient extends Client {
  constructor({ command, cwd, env }) {
    super();
    this.waiting = new Map();
    this.stderr = '';
    const [cmd, ...args] = command;
    this.proc = spawn(cmd, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], detached: true });
    this.proc.stderr.on('data', d => { this.stderr = (this.stderr + d).slice(-4000); });
    this.proc.stdin.on('error', () => {});
    readline.createInterface({ input: this.proc.stdout }).on('line', line => {
      let m;
      try { m = JSON.parse(line); } catch { return; }
      const w = m.id !== undefined && !m.method && this.waiting.get(m.id);
      if (w) { this.waiting.delete(m.id); w(m); } else this.dispatch(m);
    });
    const dead = why => {
      if (this.closed) return;
      this.closed = true;
      const tail = this.stderr.trim().split('\n').slice(-3).join(' | ');
      const err = new Error(`the server ${why}${tail ? `: ${tail}` : ''}`);
      for (const w of this.waiting.values()) w({ error: err });
      this.waiting.clear();
      this.emit('close', err);
    };
    this.proc.on('error', e => dead(`could not start (${e.message})`));
    this.proc.on('exit', (code, sig) => dead(`stopped (${sig || `exit ${code}`})`));
  }
  write(obj) {
    if (this.closed) throw new Error('the server has stopped');
    this.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\n');
  }
  request(method, params, timeoutMs, signal) {
    const id = this.next++;
    return new Promise((resolve, reject) => {
      const done = () => { clearTimeout(t); signal?.removeEventListener('abort', stop); };
      const t = setTimeout(() => { this.waiting.delete(id); done(); reject(new Error(`${method} took longer than ${timeoutMs / 1000} s`)); }, timeoutMs);
      const stop = () => {
        this.waiting.delete(id); done();
        try { this.write({ method: 'notifications/cancelled', params: { requestId: id } }); } catch {}
        reject(new Error('stopped'));
      };
      signal?.addEventListener('abort', stop, { once: true });
      this.waiting.set(id, m => {
        done();
        if (m.error instanceof Error) reject(m.error);
        else if (m.error) reject(new Error(m.error.message || 'the server returned an error'));
        else resolve(m.result);
      });
      try { this.write({ id, method, params }); } catch (e) { this.waiting.delete(id); done(); reject(e); }
    });
  }
  async notify(method, params) { this.write(params ? { method, params } : { method }); }
  reply(id, body) { try { this.write({ id, ...body }); } catch {} }
  close() {
    if (this.closed && this.proc.exitCode !== null) return;
    this.closed = true;
    const kill = sig => { try { process.kill(-this.proc.pid, sig); } catch { try { this.proc.kill(sig); } catch {} } };
    try { this.proc.stdin.end(); } catch {}
    kill('SIGTERM');
    setTimeout(() => kill('SIGKILL'), 2000).unref();
  }
}

class HttpClient extends Client {
  constructor({ url, headers }) { super(); this.url = url; this.headers = headers || {}; }
  async post(obj, timeoutMs, signal) {
    const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...this.headers };
    if (this.session) headers['mcp-session-id'] = this.session;
    if (this.protocol) headers['mcp-protocol-version'] = this.protocol;
    const res = await fetch(this.url, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', ...obj }),
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs) });
    this.session = res.headers.get('mcp-session-id') || this.session;
    if (res.status === 202 || obj.id === undefined) { await res.body?.cancel(); return null; }
    if (res.status === 401 || res.status === 403) throw new Error(`the server refused the credentials (HTTP ${res.status})`);
    if (!res.ok) throw new Error(`HTTP ${res.status} from the server`);
    if (!(res.headers.get('content-type') || '').includes('text/event-stream')) return res.json();
    let found = null;
    for (const ev of (await res.text()).split(/\r?\n\r?\n/)) {
      const data = ev.split(/\r?\n/).filter(l => l.startsWith('data:')).map(l => l.slice(5).replace(/^ /, '')).join('\n');
      let m;
      try { m = JSON.parse(data); } catch { continue; }
      if (m.id === obj.id && !m.method) found = m; else this.dispatch(m);
    }
    if (!found) throw new Error('no answer in the server\'s event stream');
    return found;
  }
  async request(method, params, timeoutMs, signal) {
    const m = await this.post({ id: this.next++, method, params }, timeoutMs, signal);
    if (m.error) throw new Error(m.error.message || 'the server returned an error');
    return m.result;
  }
  async notify(method, params) { await this.post(params ? { method, params } : { method }, 15_000); }
  reply(id, body) { this.post({ id, ...body }, 15_000).catch(() => {}); }
  close() {
    this.closed = true;
    if (this.session) fetch(this.url, { method: 'DELETE', headers: { ...this.headers, 'mcp-session-id': this.session } }).catch(() => {});
  }
}

// The server gets a plain environment: not your shell's, which can hold keys for everything else.
const PASS_ENV = ['PATH', 'HOME', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TMPDIR', 'SHELL', 'NVM_DIR', 'NVM_BIN'];

/** The environment (or headers) a server is started with: its settings, plus its secrets from the Keychain. */
export function serverEnv(name, cfg, { secrets = keychain, base = process.env } = {}) {
  // Node ignores the Keychain unless told, so a server couldn't reach sites your company signs itself.
  const env = { ...Object.fromEntries(PASS_ENV.filter(k => base[k] !== undefined).map(k => [k, base[k]])), NODE_USE_SYSTEM_CA: '1' };
  const missing = [];
  const secret = {};
  for (const v of cfg.secrets || []) {
    const s = secrets.get(account(name, v));
    if (s == null) missing.push(v); else secret[v] = s;
  }
  const fill = s => String(s).replace(/\$\{([A-Z][A-Z0-9_]*)\}/g, (_, v) => secret[v] ?? cfg.env?.[v] ?? '');
  Object.assign(env, Object.fromEntries(Object.entries(cfg.env || {}).map(([k, v]) => [k, fill(v)])), secret);
  const headers = Object.fromEntries(Object.entries(cfg.headers || {}).map(([k, v]) => [k, fill(v)]));
  return { env, headers, missing };
}

/** The running servers of one pi process. `config()` reads the current settings. */
export function createServers({ root, config, secrets = keychain, log = () => {} }) {
  const live = new Map(); // name -> Promise<{ client, tools }>

  function connect(name) {
    if (live.has(name)) return live.get(name);
    const cfg = config()[name];
    const p = (async () => {
      if (!cfg) throw new Error(`there is no MCP server called ${name}`);
      const { env, headers, missing } = serverEnv(name, cfg, { secrets });
      if (missing.length) throw new Error(`${missing.join(', ')} for ${name} ${missing.length > 1 ? 'are' : 'is'} not in the Keychain: /mcp secret ${name} ${missing[0]}`);
      const client = cfg.url ? new HttpClient({ url: cfg.url, headers }) : new StdioClient({ command: cfg.command, cwd: path.join(root, name), env });
      client.on('close', () => { if (live.get(name) === p) live.delete(name); });
      try {
        await client.open();
        const tools = await client.tools();
        log({ type: 'mcp', server: name, connected: true, tools: tools.length });
        return { client, tools };
      } catch (e) { client.close(); throw e; }
    })();
    live.set(name, p);
    p.catch(() => { if (live.get(name) === p) live.delete(name); });
    return p;
  }

  return {
    connect,
    async call(name, tool, args, opts) {
      const { client } = await connect(name);
      return client.call(tool, args, opts);
    },
    async close(name) {
      const p = live.get(name);
      live.delete(name);
      if (p) (await p.catch(() => null))?.client.close();
    },
    async closeAll() { await Promise.all([...live.keys()].map(n => this.close(n))); },
    running: () => [...live.keys()],
  };
}

/** What a tool returned, as pi content. Text is cut short so one answer can't fill the model's memory. */
export function toContent(result, limit = 40_000) {
  const out = [];
  for (const c of result?.content || []) {
    if (c.type === 'text') out.push({ type: 'text', text: c.text });
    else if (c.type === 'image' && c.data) out.push({ type: 'image', data: c.data, mimeType: c.mimeType });
    else if (c.type === 'resource' && typeof c.resource?.text === 'string') out.push({ type: 'text', text: c.resource.text });
    else out.push({ type: 'text', text: JSON.stringify(c) });
  }
  if (!out.length && result?.structuredContent) out.push({ type: 'text', text: JSON.stringify(result.structuredContent, null, 2) });
  if (!out.length) out.push({ type: 'text', text: '(no content)' });
  for (const c of out) if (c.type === 'text' && c.text.length > limit) c.text = `${c.text.slice(0, limit)}\n… (${c.text.length - limit} more characters cut; ask for less, e.g. a filter or a page)`;
  return out;
}

export const readOnly = tool => tool?.annotations?.readOnlyHint === true;

/** A call's arguments in a few short lines, for a question. */
export function showArgs(args, clean = s => s) {
  const lines = Object.entries(args || {}).slice(0, 8).map(([k, v]) => {
    const s = typeof v === 'string' ? v : JSON.stringify(v);
    return `  ${clean(k)}: ${clean(s).slice(0, 120)}${s.length > 120 ? '…' : ''}`;
  });
  if (Object.keys(args || {}).length > 8) lines.push(`  … and ${Object.keys(args).length - 8} more`);
  return lines.join('\n');
}

// ---------- installing, updating, removing ----------
// `ui` is how to ask: { select(title, options), input(title, placeholder), secret(title), show(title, text), notify(text, level) }.
// The same steps run inside ih (pi's dialogs) and in the shell (`ih mcp …`).

const NO = 'No';
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
const tidy = p => { const h = os.homedir(); return p === h || p.startsWith(h + '/') ? '~' + p.slice(h.length) : p; };

function listFiles(files, max = 12) {
  return files.slice(0, max).join(', ') + (files.length > max ? `, … ${files.length - max} more` : '');
}

/** Ask about each environment variable the code reads that isn't set up yet. */
async function askEnv(ui, name, cfg, wanted, secrets) {
  const known = new Set([...(cfg.secrets || []), ...Object.keys(cfg.env || {}), ...(cfg.unset || [])]);
  for (const v of wanted.filter(v => !known.has(v))) {
    const SECRET = 'A secret: keep it in the Keychain', SETTING = 'A setting: type its value', LEAVE = 'Leave it unset';
    const a = await ui.select(`${name} reads ${v}. What is it?`, looksSecret(v) ? [SECRET, SETTING, LEAVE] : [SETTING, SECRET, LEAVE]);
    if (a === SECRET) await setSecret(ui, name, cfg, v, secrets);
    else if (a === SETTING) {
      const val = await ui.input(`${v} for ${name}`, '');
      if (val) cfg.env = { ...cfg.env, [v]: val };
    } else if (a === LEAVE) cfg.unset = [...new Set([...(cfg.unset || []), v])]; // not asked again on updates
  }
}

async function setSecret(ui, name, cfg, v, secrets) {
  const val = await ui.secret(`${v} for ${name} (typing is hidden; it goes to the Keychain, never to the agent)`);
  if (!val) return ui.notify(`${v}: nothing typed, so nothing saved.`, 'warning');
  secrets.set(account(name, v), val);
  cfg.secrets = [...new Set([...(cfg.secrets || []), v])];
}

/**
 * Install `from` as server `name`, or update `name` from its source. Returns { name, cfg }, or null.
 * The files are copied first and the copy is what you see and what runs: the original can change
 * while you read, but nothing you haven't seen gets in.
 */
export async function installFlow({ ui, policy, root, from, url, name, update = false, secrets = keychain, connect }) {
  const servers = policy.get().mcp;
  if (url || (update && servers[name]?.url)) return urlFlow({ ui, policy, url: url || servers[name].url, name, update, secrets, connect });
  if (update) {
    if (!servers[name]) throw new Error(`there is no MCP server called ${name}`);
    from = servers[name].source;
    if (!from || !fs.existsSync(from)) throw new Error(`${name} was installed from ${from || 'an unknown folder'}, which is gone. Install it again with /mcp install <folder>.`);
  }
  from = fs.realpathSync(from);
  if (!fs.statSync(from).isDirectory()) throw new Error(`${from} is not a folder`);
  if (!update) {
    const guess = path.basename(from).toLowerCase().replace(/[-_]?mcp[-_]?(server)?/g, '').replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'server';
    name = name || (await ui.input(`Name for this server (Enter for "${guess}")`, guess))?.trim() || guess;
    if (!validName(name)) throw new Error('a name is letters, digits, - and _ (up to 32)');
    if (servers[name]) {
      const a = await ui.select(`There already is a server called ${name} (from ${tidy(servers[name].source || '?')}). Replace it?`, [NO, 'Yes, replace it']);
      if (a !== 'Yes, replace it') return null;
    }
  }
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const dest = path.join(root, name);
  const snap = path.join(root, `.${name}.new-${process.pid}`);
  fs.rmSync(snap, { recursive: true, force: true });
  try {
    const { links } = copyTree(from, snap);
    const info = describe(snap);
    if (!info.files.length) throw new Error(`${from} has no files to install`);
    const cfg = update ? structuredClone(servers[name]) : { source: from, mode: 'ask', sensitive: true, secrets: [], env: {} };
    if (!update) {
      const guess = info.command ? showCommand(info.command) : '';
      const typed = (await ui.input(`Command that starts it, run in its folder${guess ? ` (Enter for: ${guess})` : ''}`, guess))?.trim() || guess;
      if (!typed) throw new Error('no command given');
      cfg.command = splitCommand(typed);
    }
    const linkNote = links.length ? `\nLeft out (links): ${listFiles(links, 5)}` : '';
    const where = `It runs on your Mac, outside the sandbox, with the secrets you give it. The agent can't change the installed copy.`;
    let title, YES, SHOW, text;
    if (update) {
      const c = changes(dest, snap);
      if (!c.added.length && !c.removed.length && !c.changed.length) {
        policy.update(p => { p.mcp[name].hash = treeHash(snap); });
        ui.notify(`${name}: the installed copy already matches ${tidy(from)}.`, 'info');
        return { name, cfg: policy.get().mcp[name] };
      }
      title = `Update ${name} from ${tidy(from)}?\n` + [c.changed.length && `Changed: ${listFiles(c.changed)}`, c.added.length && `Added: ${listFiles(c.added)}`, c.removed.length && `Removed: ${listFiles(c.removed)}`].filter(Boolean).join('\n') + linkNote + `\n${where}`;
      YES = 'Yes, update it'; SHOW = 'Show me the changes first'; text = c.text;
    } else {
      title = `Install ${name} from ${tidy(from)}?\n${plural(info.files.length, 'file')} (${Math.ceil(info.bytes / 1024)} KB): ${listFiles(info.files)}${linkNote}\nStarts with: ${showCommand(cfg.command)}\n${where}`;
      YES = 'Yes, install it'; SHOW = 'Show me the code first'; text = contents(snap, info.files);
    }
    let a = await ui.select(title, [NO, SHOW, YES]);
    if (a === SHOW) {
      await ui.show(update ? `Changes to ${name}` : `${name}: every file`, text);
      a = await ui.select(title, [NO, YES]);
    }
    if (a !== YES) { ui.notify(`${name}: nothing ${update ? 'updated' : 'installed'}.`, 'info'); return null; }

    const deps = installDeps(snap);
    if (fs.existsSync(dest)) fs.rmSync(dest, { recursive: true, force: true });
    fs.renameSync(snap, dest);
    cfg.hash = treeHash(dest);
    cfg.installed = new Date().toISOString();
    if (deps) ui.notify(`${name}: fetched its npm packages (${listFiles(deps, 6)}) without running their install scripts.`, 'info');

    await askEnv(ui, name, cfg, info.env, secrets);
    if (!update && !info.env.length) {
      const v = (await ui.input(`Does ${name} need a token? Name of the environment variable it reads (Enter for none)`, ''))?.trim();
      if (v && /^[A-Z][A-Z0-9_]*$/i.test(v)) await setSecret(ui, name, cfg, v, secrets);
    }
    policy.update(p => { p.mcp[name] = cfg; });

    // Which tools: on install all are new; on update only the ones you haven't seen.
    let tools = null;
    try { tools = await connect(name); }
    catch (e) { ui.notify(`${name} is installed but didn't start: ${e.message}. Fix it, then /mcp update ${name}.`, 'error'); }
    if (tools) {
      const fresh = tools.filter(t => !(cfg.tools || []).includes(t.name) && !(cfg.off || []).includes(t.name));
      if (fresh.length) {
        const ro = fresh.filter(readOnly);
        const ALL = `All ${plural(fresh.length, 'tool')}`, RO = `Only the read-only ones (${ro.length})`, NONE = update ? 'None of the new ones' : 'None for now';
        await pickTools(ui, name, cfg, tools, update);
      }
    }
    return finish(ui, policy, name, cfg, update);
  } finally { fs.rmSync(snap, { recursive: true, force: true }); }
}

// Names and descriptions come from the server: keep them to one plain line each.
const plain = s => String(s ?? '').replace(/[\p{Cc}\p{Cf}\u2028\u2029]+/gu, ' ').trim();

/** Which of the tools you haven't decided on yet to turn on. */
async function pickTools(ui, name, cfg, tools, update) {
  const fresh = tools.filter(t => !(cfg.tools || []).includes(t.name) && !(cfg.off || []).includes(t.name));
  if (!fresh.length) return;
  const ro = fresh.filter(readOnly);
  const ALL = `All ${plural(fresh.length, 'tool')}`, RO = `Only the read-only ones (${ro.length})`, NONE = update ? 'None of the new ones' : 'None for now';
  const list = fresh.slice(0, 15).map(t => `  ${plain(t.name)}${readOnly(t) ? ' (read-only)' : ''}${t.description ? ` — ${plain(t.description.split('\n')[0]).slice(0, 70)}` : ''}`).join('\n');
  const pick = await ui.select(`${name} offers ${update ? 'new tools' : plural(fresh.length, 'tool')}:\n${list}${fresh.length > 15 ? `\n  … ${fresh.length - 15} more` : ''}\nTurn on:`,
    ro.length && ro.length < fresh.length ? [ALL, RO, NONE] : [ALL, NONE]);
  const on = pick === ALL ? fresh : pick === RO ? ro : [];
  cfg.tools = [...(cfg.tools || []), ...on.map(t => t.name)];
  cfg.off = [...(cfg.off || []), ...fresh.filter(t => !on.includes(t)).map(t => t.name)];
}

async function finish(ui, policy, name, cfg, update) {
  if (!update) {
    const ASK = 'Ask me each time (recommended)', TELL = 'Tell me, but don\'t ask', ALLOW = 'Neither ask nor tell';
    const m = await ui.select(`When the agent uses ${name}:\nTools that can change things always ask, whatever you pick here.`, [ASK, TELL, ALLOW]);
    cfg.mode = m === TELL ? 'tell' : m === ALLOW ? 'allow' : 'ask';
    const s = await ui.select(`Is what ${name} returns sensitive?\nIf so, once the agent has read some, any outside site it hasn't been given asks you first, until you quit or start /new.`, ['Yes, treat it as sensitive', 'No']);
    cfg.sensitive = s !== 'No';
  }
  policy.update(p => { p.mcp[name] = cfg; });
  ui.notify(`${name} is ${update ? 'updated' : 'installed'}: ${plural((cfg.tools || []).length, 'tool')} on, ${MODE_HELP[cfg.mode]}${cfg.sensitive ? ', sensitive' : ''}. Change it with /mcp.`, 'info');
  return { name, cfg };
}

/** A hosted server (streamable HTTP): nothing to copy, just where it is and the token it takes. */
async function urlFlow({ ui, policy, url, name, update, secrets, connect }) {
  let u;
  try { u = new URL(url); } catch { throw new Error(`${url} is not a URL`); }
  if (u.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(u.hostname)) throw new Error('a hosted MCP server must use https (a token would travel in the clear)');
  const servers = policy.get().mcp;
  let cfg;
  if (update) cfg = structuredClone(servers[name]);
  else {
    const guess = u.hostname.split('.').filter(p => !['www', 'mcp', 'api', 'com', 'net', 'org', 'io', 'dev'].includes(p))[0]?.replace(/[^a-z0-9_-]/gi, '') || 'server';
    name = name || (await ui.input(`Name for this server (Enter for "${guess}")`, guess))?.trim() || guess;
    if (!validName(name)) throw new Error('a name is letters, digits, - and _ (up to 32)');
    if (servers[name] && await ui.select(`There already is a server called ${name}. Replace it?`, [NO, 'Yes, replace it']) !== 'Yes, replace it') return null;
    if (await ui.select(`Connect to ${u.origin}${u.pathname} as an MCP server called ${name}?\nIt is reached from your Mac, not from the sandbox, with the token you give it.`, [NO, 'Yes']) !== 'Yes') return null;
    cfg = { url: u.href, mode: 'ask', sensitive: true, secrets: [], headers: {} };
    const v = (await ui.input('Does it need a token? It is sent as "Authorization: Bearer <token>". Name to keep it under (Enter for none)', ''))?.trim();
    if (v) {
      if (!/^[A-Z][A-Z0-9_]*$/i.test(v)) throw new Error('a name like GITLAB_TOKEN: letters, digits and _');
      await setSecret(ui, name, cfg, v, secrets);
      cfg.headers = { Authorization: `Bearer \${${v}}` };
    }
    policy.update(p => { p.mcp[name] = cfg; });
  }
  let tools = null;
  try { tools = await connect(name); }
  catch (e) { ui.notify(`${name} is saved but didn't answer: ${e.message}. Check the URL and token, then /mcp restart ${name}.`, 'error'); }
  if (tools) await pickTools(ui, name, cfg, tools, update);
  return finish(ui, policy, name, cfg, update);
}

export function removeServer({ policy, root, name, secrets = keychain }) {
  const cfg = policy.get().mcp[name];
  if (!cfg) return false;
  for (const v of cfg.secrets || []) secrets.delete(account(name, v));
  fs.rmSync(path.join(root, name), { recursive: true, force: true });
  policy.update(p => { delete p.mcp[name]; });
  return true;
}

export async function secretFlow({ ui, policy, name, variable, secrets = keychain }) {
  const cfg = policy.get().mcp[name];
  if (!cfg) throw new Error(`there is no MCP server called ${name}`);
  if (!/^[A-Z][A-Z0-9_]*$/i.test(variable || '')) throw new Error('give the name of the environment variable, e.g. GITLAB_TOKEN');
  await setSecret(ui, name, cfg, variable, secrets);
  policy.update(p => { p.mcp[name] = cfg; });
}

/** Servers whose original folder changed since you approved them. */
export function changedSources(servers) {
  return Object.entries(servers).filter(([, c]) => {
    if (!c.source || !c.hash || !fs.existsSync(c.source)) return false;
    try { return treeHash(c.source) !== c.hash; } catch { return false; }
  }).map(([n]) => n);
}

export const summaryOf = (name, c) => `${name}: ${MODE_HELP[c.mode] || c.mode}${c.sensitive ? ', sensitive' : ''}, ${plural((c.tools || []).length, 'tool')} on${c.source ? `, from ${tidy(c.source)}` : ''}`;
