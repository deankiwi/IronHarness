// File grants. The agent never sees your real files: each grant is mirrored into
// <home>/shares/<name>, which is the only host directory mounted into the container (at /mnt).
//
//   ro  mirror is a copy; anything the agent does to it is discarded and re-copied from the original.
//   rw  two-way sync: agent edits are pushed to the original, your edits are pulled into the mirror.
//       Deleted files go to <home>/trash; when both sides changed, your version wins and the
//       agent's goes to <home>/conflicts.
//   off the mirror is deleted (after one last push for rw), so access ends immediately.
//
// Because the agent only ever touches copies, switching a mode or revoking a grant is instant and
// complete: open file descriptors in the container point at throwaway copies that nothing reads.
//
// The module also owns *requests*: the agent asks for a path (via the ironharness__request_access
// MCP tool) and the user approves in the UI. Policy lives in policy.grants; this module follows it.
import { EventEmitter } from 'node:events';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export const MAX_FILES = 20000;
export const MAX_TOTAL_BYTES = 1024 ** 3;       // 1 GiB per grant
export const MAX_FILE_BYTES = 200 * 1024 ** 2;  // 200 MiB per file
const TICK_MS = 1500;
const REQUEST_TTL_MS = 15 * 60_000;
const NAME_RE = /^[a-z0-9][a-z0-9_.-]{0,39}$/;

// Never granted, even by mistake. (Matched against the real path.)
const SECRET_HOME_DIRS = ['.ssh', '.gnupg', '.aws', '.azure', '.kube', '.docker', '.password-store', '.config/gcloud', '.config/gh',
  '.claude', '.pi', '.local/share/keyrings', 'Library/Keychains', 'Library/Cookies', 'Library/Application Support/Google/Chrome',
  'Library/Application Support/Firefox', 'Library/Safari', 'Library/Messages', 'Library/Mail'];
const SYSTEM_DIRS = ['/System', '/usr', '/bin', '/sbin', '/etc', '/private/etc', '/var', '/private/var', '/dev', '/proc', '/sys', '/Library', '/Applications', '/Volumes'];
// Skipped inside shared directories (secrets and bulk). Naming a single file grants it regardless.
const SKIP_DIRS = new Set(['node_modules', '.venv', 'venv', '__pycache__', '.Trash', '.ssh', '.gnupg', '.aws']);
const SKIP_FILE = [/^\.DS_Store$/, /^\.env(\..+)?$/, /\.(pem|key|p12|pfx|keystore)$/i, /^id_(rsa|dsa|ecdsa|ed25519)(\.pub)?$/, /^\.(npmrc|netrc|git-credentials|pypirc)$/, /^credentials(\.json)?$/i];
const KEEP = /^\.env\.(example|sample|template)$/;

const within = (p, dir) => p === dir || p.startsWith(dir.endsWith(path.sep) ? dir : dir + path.sep);
const real = p => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
const skipFile = n => !KEEP.test(n) && SKIP_FILE.some(re => re.test(n));
export const isSecretName = skipFile;

/** Normalise what people paste or drag: ~, quotes, "\ " escapes from Terminal, file:// URLs. */
export function cleanPath(raw, home = os.homedir()) {
  let p = String(raw ?? '').trim();
  if (!p) return '';
  if (/^file:\/\//i.test(p)) { try { p = decodeURIComponent(new URL(p).pathname); } catch {} }
  if ((p.startsWith('"') && p.endsWith('"')) || (p.startsWith("'") && p.endsWith("'"))) p = p.slice(1, -1);
  p = p.replace(/\\(.)/g, '$1');
  if (p === '~') p = home; else if (p.startsWith('~/')) p = path.join(home, p.slice(2));
  return p;
}

export function create({ store, paths, home = os.homedir(), tickMs = TICK_MS, requestTtlMs = REQUEST_TTL_MS } = {}) {
  paths = paths || store.paths;
  const ev = new EventEmitter();
  const requests = new Map();          // id -> { id, path, real, kind, mode, reason, ts, waiters:Set }
  const status = new Map();            // grant id -> { files, bytes, synced, error, pushed, conflicts }
  const states = new Map();            // grant name -> { base: { rel: { o:[size,mtime], m:[size,mtime] } } }
  let chain = Promise.resolve();       // serialises syncs and reconciles
  let timer = null;
  let stopped = false;

  const log = e => { try { store.log({ type: 'files', ...e }); } catch {} };
  const queue = fn => (chain = chain.then(fn, fn).catch(e => log({ action: 'error', error: String(e?.message || e) })));

  // ---------- validation ----------

  /** Resolve and vet a host path. Throws Error with a user-readable message. */
  function check(raw) {
    const p = cleanPath(raw, home);
    if (!p) throw new Error('no path given');
    if (!path.isAbsolute(p)) throw new Error(`"${p}" is not an absolute path (use the full path, or ~/…)`);
    let rp;
    try { rp = fs.realpathSync(p); } catch { throw new Error(`${p} does not exist on the host`); }
    const st = fs.statSync(rp);
    if (!st.isDirectory() && !st.isFile()) throw new Error('only regular files and folders can be shared');
    const h = real(home);
    const deny = [real(paths.home), ...SECRET_HOME_DIRS.map(d => real(path.join(h, d))), ...SYSTEM_DIRS.map(real)];
    for (const d of deny) {
      if (within(rp, d)) throw new Error(`${rp} is inside a protected location (${d}) and can't be shared`);
      if (st.isDirectory() && within(d, rp)) throw new Error(`${rp} contains a protected location (${d}); pick a narrower folder`);
    }
    if (rp === '/' || rp === h || rp === path.dirname(h)) throw new Error('refusing to share your whole home folder; pick a subfolder');
    return { real: rp, kind: st.isDirectory() ? 'dir' : 'file', size: st.size };
  }

  const mirrorRoot = g => path.join(paths.shares, g.name);
  const originFile = g => g.host_path;
  // Where the agent finds a host path inside this grant, or null.
  function agentPath(g, hostPath) {
    if (g.kind === 'file') return hostPath === g.host_path ? `/mnt/${g.name}/${path.basename(g.host_path)}` : null;
    if (!within(hostPath, g.host_path)) return null;
    const rel = path.relative(g.host_path, hostPath);
    return rel ? `/mnt/${g.name}/${rel.split(path.sep).join('/')}` : `/mnt/${g.name}`;
  }
  const modeOk = (have, want) => have === 'rw' || (have === 'ro' && want === 'ro');

  function uniqueName(base) {
    let n = String(base).toLowerCase().replace(/[^a-z0-9_.-]+/g, '-').replace(/^[-_.]+/, '').slice(0, 36) || 'share';
    if (!NAME_RE.test(n)) n = 'share';
    const taken = new Set(store.get().grants.map(g => g.name));
    if (!taken.has(n)) return n;
    for (let i = 2; ; i++) if (!taken.has(`${n}-${i}`)) return `${n}-${i}`;
  }

  // ---------- grants (policy edits; syncing follows via the change listener) ----------

  function add({ host_path, mode = 'ro', name, minutes, reason } = {}) {
    if (!['ro', 'rw', 'off'].includes(mode)) throw new Error('mode must be ro, rw or off');
    const c = check(host_path);
    const existing = store.get().grants.find(g => g.host_path === c.real);
    if (existing) {
      store.update(p => { const g = p.grants.find(x => x.id === existing.id); g.mode = mode; if (minutes) g.expires = Date.now() + minutes * 60_000; else delete g.expires; });
      log({ action: 'mode', name: existing.name, mode, host_path: c.real });
      return store.get().grants.find(g => g.id === existing.id);
    }
    const g = { id: crypto.randomBytes(5).toString('hex'), name: uniqueName(name || (c.kind === 'file' ? path.parse(c.real).name : path.basename(c.real))), host_path: c.real,
                kind: c.kind, mode, created: Date.now(), ...(minutes ? { expires: Date.now() + minutes * 60_000 } : {}), ...(reason ? { reason: String(reason).slice(0, 300) } : {}) };
    store.update(p => { p.grants.push(g); });
    log({ action: 'grant', name: g.name, mode, host_path: g.host_path, kind: g.kind, ...(g.expires ? { expires: g.expires } : {}) });
    return g;
  }

  function setMode(id, mode) {
    if (!['ro', 'rw', 'off'].includes(mode)) throw new Error('mode must be ro, rw or off');
    const g = find(id);
    store.update(p => { p.grants.find(x => x.id === g.id).mode = mode; });
    log({ action: 'mode', name: g.name, mode, host_path: g.host_path });
  }
  function setExpiry(id, minutes) {
    const g = find(id);
    store.update(p => { const x = p.grants.find(y => y.id === g.id); if (minutes) x.expires = Date.now() + minutes * 60_000; else delete x.expires; });
  }
  function remove(id) {
    const g = find(id);
    store.update(p => { p.grants = p.grants.filter(x => x.id !== g.id); });
    log({ action: 'revoke', name: g.name, host_path: g.host_path });
  }
  function find(idOrName) {
    const g = store.get().grants.find(x => x.id === idOrName || x.name === idOrName);
    if (!g) throw Object.assign(new Error('no such grant'), { status: 404 });
    return g;
  }

  function list() {
    return store.get().grants.map(g => ({ ...g, agent_path: g.kind === 'file' ? `/mnt/${g.name}/${path.basename(g.host_path)}` : `/mnt/${g.name}`, status: status.get(g.id) || null }));
  }

  // ---------- requests from the agent ----------

  /**
   * The agent asks for a host path. Resolves to
   *   { granted: true, path, mode, ... }  or  { granted: false, reason }
   * If an existing grant already covers it, answers at once. Otherwise queues a pending request
   * (shown in the UI) and waits up to waitMs; the request stays open after that so a late approval
   * still works when the agent asks again.
   */
  async function request({ path: raw, mode = 'ro', reason = '', waitMs = 50_000 } = {}) {
    if (!['ro', 'rw'].includes(mode)) mode = 'ro';
    let c;
    try { c = check(raw); } catch (e) { return { granted: false, reason: e.message }; }
    for (const g of store.get().grants) {
      const ap = g.mode !== 'off' && modeOk(g.mode, mode) && agentPath(g, c.real);
      if (ap) return { granted: true, path: ap, mode: g.mode, already: true };
    }
    let r = [...requests.values()].find(x => x.real === c.real && x.mode === mode);
    if (!r) {
      r = { id: crypto.randomBytes(5).toString('hex'), path: c.real, real: c.real, kind: c.kind, size: c.size, mode, reason: String(reason || '').slice(0, 500), ts: Date.now(), waiters: new Set() };
      r.timer = setTimeout(() => finish(r, { granted: false, reason: 'The request expired without an answer.' }, 'expired'), requestTtlMs);
      r.timer.unref?.();
      requests.set(r.id, r);
      log({ action: 'request', id: r.id, host_path: r.path, mode, reason: r.reason });
      ev.emit('request', publicReq(r));
    }
    return new Promise(res => {
      const t = setTimeout(() => { r.waiters.delete(w); res({ granted: false, pending: true, reason: `Waiting for the user to approve access to ${c.real}. Tell the user, then call request_access again once they have approved.` }); }, waitMs);
      t.unref?.();
      const w = out => { clearTimeout(t); res(out); };
      r.waiters.add(w);
    });
  }

  const publicReq = r => ({ id: r.id, path: r.path, kind: r.kind, size: r.size, mode: r.mode, reason: r.reason, ts: r.ts });
  const listRequests = () => [...requests.values()].map(publicReq);

  function finish(r, result, decision) {
    if (!requests.delete(r.id)) return;
    clearTimeout(r.timer);
    for (const w of r.waiters) w(result);
    ev.emit('resolved', { id: r.id, path: r.path, decision });
  }

  /** decide(id, 'allow'|'deny', { mode, minutes }) – mode defaults to what was asked for. */
  async function decide(id, action, { mode, minutes } = {}) {
    const r = requests.get(id);
    if (!r) return false;
    if (action === 'deny') {
      log({ action: 'request-denied', id, host_path: r.path });
      finish(r, { granted: false, reason: 'The user denied access to this path. That is final for now: do not look for another way to read it (other paths, copies, shell tricks). Continue without it, or tell the user what you need and why.' }, 'deny');
      return true;
    }
    const m = ['ro', 'rw'].includes(mode) ? mode : r.mode;
    let g;
    try { g = add({ host_path: r.path, mode: m, minutes: minutes || undefined, reason: r.reason }); }
    catch (e) { finish(r, { granted: false, reason: e.message }, 'error'); return true; }
    await settled();
    log({ action: 'request-allowed', id, host_path: r.path, mode: m });
    finish(r, { granted: true, path: agentPath(g, r.path), mode: m }, 'allow');
    return true;
  }

  // ---------- scanning and syncing ----------

  async function scan(root, kind, { all = false } = {}) {
    const out = new Map();
    let bytes = 0, skipped = 0;
    if (kind === 'file') {
      try { const st = await fsp.stat(root); if (st.isFile()) { out.set(path.basename(root), [st.size, Math.floor(st.mtimeMs)]); bytes = st.size; } } catch {}
      return { files: out, bytes, skipped, overflow: false };
    }
    let overflow = false;
    async function walk(dir, rel) {
      let ents;
      try { ents = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
      for (const e of ents) {
        if (overflow) return;
        const r = rel ? `${rel}/${e.name}` : e.name;
        if (e.isSymbolicLink()) { skipped++; continue; }
        if (e.isDirectory()) { if (!all && SKIP_DIRS.has(e.name)) { skipped++; continue; } await walk(path.join(dir, e.name), r); continue; }
        if (!e.isFile()) continue;
        if (!all && skipFile(e.name)) { skipped++; continue; }
        let st; try { st = await fsp.lstat(path.join(dir, e.name)); } catch { continue; }
        out.set(r, [st.size, Math.floor(st.mtimeMs)]);
        bytes += st.size;
        if (out.size > MAX_FILES || bytes > MAX_TOTAL_BYTES) { overflow = true; return; }
      }
    }
    await walk(root, '');
    return { files: out, bytes, skipped, overflow };
  }

  const same = (a, b) => (!a && !b) || (a && b && a[0] === b[0] && a[1] === b[1]);
  const stOf = async p => { try { const s = await fsp.stat(p); return [s.size, Math.floor(s.mtimeMs)]; } catch { return null; } };

  // Create dirs from root down to `dir`, making mirror dirs world-writable for rw grants (the
  // container user is not the host user) and plain 755 otherwise.
  async function mkdirs(root, dir, mode) {
    const rel = path.relative(root, dir);
    let cur = root;
    for (const part of rel ? rel.split(path.sep) : []) {
      cur = path.join(cur, part);
      try { await fsp.mkdir(cur, { mode: 0o755 }); await fsp.chmod(cur, mode === 'rw' ? 0o777 : 0o755); } catch (e) { if (e.code !== 'EEXIST') throw e; }
    }
  }

  async function copyTo(src, dst, { toMirror, mode, root }) {
    if (toMirror) await mkdirs(root, path.dirname(dst), mode); else await fsp.mkdir(path.dirname(dst), { recursive: true });
    const tmp = `${dst}.ih-tmp-${process.pid}`;
    await fsp.copyFile(src, tmp);
    const s = await fsp.stat(src);
    await fsp.utimes(tmp, s.atime, s.mtime);
    if (toMirror) await fsp.chmod(tmp, mode === 'rw' ? 0o666 : 0o444);
    await fsp.rename(tmp, dst);
  }

  // Before the agent overwrites one of your real files, keep the previous version (last 5).
  async function backup(g, rel, file) {
    const dir = path.join(paths.backups, g.name, path.dirname(rel));
    const stem = path.basename(rel);
    await fsp.mkdir(dir, { recursive: true });
    await fsp.copyFile(file, path.join(dir, `${stem}.${Date.now()}`));
    const olds = (await fsp.readdir(dir)).filter(n => n.startsWith(stem + '.') && /^\d+$/.test(n.slice(stem.length + 1))).sort();
    for (const n of olds.slice(0, -5)) await fsp.rm(path.join(dir, n), { force: true });
  }

  function statePath(g) { return path.join(paths.shareState, `${g.name}.json`); }
  function loadState(g) {
    if (states.has(g.name)) return states.get(g.name);
    let s; try { s = JSON.parse(fs.readFileSync(statePath(g), 'utf8')); } catch { s = { base: {} }; }
    s.base ||= {};
    states.set(g.name, s);
    return s;
  }
  function saveState(g) { try { fs.writeFileSync(statePath(g), JSON.stringify(states.get(g.name))); } catch {} }

  async function syncGrant(g) {
    const stat = { files: 0, bytes: 0, skipped: 0, synced: Date.now(), error: null, pushed: 0, pulled: 0, conflicts: 0, deleted: 0 };
    status.set(g.id, stat);
    const mroot = mirrorRoot(g);
    const oroot = originFile(g);
    try {
      if (!fs.existsSync(oroot)) { stat.error = 'original no longer exists on the host'; return stat; }
      await fsp.mkdir(mroot, { recursive: true, mode: g.mode === 'rw' ? 0o777 : 0o755 });
      await fsp.chmod(mroot, g.mode === 'rw' ? 0o777 : 0o755).catch(() => {});
      const O = await scan(oroot, g.kind, { all: g.kind === 'file' });
      if (O.overflow) { stat.error = `too large to share (more than ${MAX_FILES} files or ${MAX_TOTAL_BYTES / 1024 ** 3} GiB); share a subfolder`; return stat; }
      const M = await scan(g.kind === 'file' ? mroot : mroot, 'dir', { all: g.kind === 'file' });
      const state = loadState(g);
      const base = state.base;
      const rels = new Set([...O.files.keys(), ...M.files.keys(), ...Object.keys(base)]);
      const oPath = rel => g.kind === 'file' ? oroot : path.join(oroot, rel);
      const mPath = rel => path.join(mroot, rel);
      stat.skipped = O.skipped;

      for (const rel of rels) {
        const o = O.files.get(rel) || null, m = M.files.get(rel) || null, b = base[rel];
        const oCh = !same(o, b?.o || null), mCh = !same(m, b?.m || null);
        try {
          if (g.mode === 'ro') {
            // Mirror is a pure copy of the original: restore anything that drifted.
            if (o && (!m || oCh || mCh)) { await copyTo(oPath(rel), mPath(rel), { toMirror: true, mode: 'ro', root: mroot }); stat.pulled++; base[rel] = { o, m: await stOf(mPath(rel)) }; }
            else if (!o && m) { await fsp.rm(mPath(rel), { force: true }); delete base[rel]; }
            else if (!o && !m) delete base[rel];
            continue;
          }
          // rw
          if (!oCh && !mCh) continue;
          if (o && m && !oCh && mCh) { // agent edited, original untouched: push
            if (m[0] > MAX_FILE_BYTES) { log({ action: 'push-skipped', name: g.name, rel, reason: 'too large' }); continue; }
            await backup(g, rel, oPath(rel));
            await copyTo(mPath(rel), oPath(rel), { toMirror: false });
            base[rel] = { o: await stOf(oPath(rel)), m: await stOf(mPath(rel)) }; stat.pushed++;
            log({ action: 'push', name: g.name, rel, bytes: m[0] });
          } else if (!o && m && !oCh && mCh) { // agent created a file: push
            if (m[0] > MAX_FILE_BYTES) { log({ action: 'push-skipped', name: g.name, rel, reason: 'too large' }); continue; }
            if (g.kind === 'dir' && skipFile(path.basename(rel))) continue;
            await copyTo(mPath(rel), oPath(rel), { toMirror: false });
            base[rel] = { o: await stOf(oPath(rel)), m: await stOf(mPath(rel)) }; stat.pushed++;
            log({ action: 'push', name: g.name, rel, bytes: m[0], created: true });
          } else if (o && !m && !oCh && mCh) { // agent deleted a file: move original to trash
            const dst = path.join(paths.trash, `${new Date().toISOString().replace(/[:.]/g, '-')}-${g.name}`, rel);
            await fsp.mkdir(path.dirname(dst), { recursive: true });
            await fsp.rename(oPath(rel), dst).catch(async () => { await fsp.copyFile(oPath(rel), dst); await fsp.rm(oPath(rel)); });
            delete base[rel]; stat.deleted++;
            log({ action: 'delete', name: g.name, rel, trash: dst });
          } else if (oCh && !mCh) { // you changed it: pull
            if (o) { await copyTo(oPath(rel), mPath(rel), { toMirror: true, mode: 'rw', root: mroot }); base[rel] = { o, m: await stOf(mPath(rel)) }; stat.pulled++; }
            else { await fsp.rm(mPath(rel), { force: true }); delete base[rel]; }
          } else { // both changed: your original wins, the agent's copy is kept aside
            if (m) {
              const dst = path.join(paths.conflicts, g.name, `${rel}.${Date.now()}`);
              await fsp.mkdir(path.dirname(dst), { recursive: true });
              await fsp.copyFile(mPath(rel), dst);
            }
            if (o) { await copyTo(oPath(rel), mPath(rel), { toMirror: true, mode: 'rw', root: mroot }); base[rel] = { o, m: await stOf(mPath(rel)) }; }
            else { await fsp.rm(mPath(rel), { force: true }); delete base[rel]; }
            stat.conflicts++;
            log({ action: 'conflict', name: g.name, rel });
          }
        } catch (e) { log({ action: 'sync-error', name: g.name, rel, error: e.message }); }
      }
      saveState(g);
      const after = await scan(mroot, 'dir', { all: g.kind === 'file' });
      stat.files = after.files.size; stat.bytes = after.bytes;
    } catch (e) { stat.error = e.message; }
    return stat;
  }

  async function removeMirror(g) {
    await fsp.rm(mirrorRoot(g), { recursive: true, force: true });
    states.delete(g.name);
    await fsp.rm(statePath(g), { force: true });
    status.delete(g.id);
  }

  // Bring mirrors in line with policy. prev is used to flush an rw grant before it stops being rw.
  async function reconcile(policy, prev) {
    const now = new Map(policy.grants.map(g => [g.id, g]));
    for (const pg of prev?.grants || []) {
      const g = now.get(pg.id);
      if (pg.mode === 'rw' && (!g || g.mode !== 'rw') && fs.existsSync(mirrorRoot(pg))) await syncGrant({ ...pg, mode: 'rw' });
      if (!g || g.mode === 'off') await removeMirror(pg);
      else if (g.mode !== pg.mode) { await fixPerms(g); }
    }
    for (const g of policy.grants) if (g.mode !== 'off') await syncGrant(g);
    // Orphaned mirrors (e.g. left over from a crash).
    const keep = new Set(policy.grants.filter(g => g.mode !== 'off').map(g => g.name));
    for (const d of await fsp.readdir(paths.shares).catch(() => [])) {
      if (!keep.has(d)) await fsp.rm(path.join(paths.shares, d), { recursive: true, force: true });
    }
  }

  async function fixPerms(g) {
    const rw = g.mode === 'rw';
    const walk = async dir => {
      await fsp.chmod(dir, rw ? 0o777 : 0o755).catch(() => {});
      for (const e of await fsp.readdir(dir, { withFileTypes: true }).catch(() => [])) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) await walk(p); else if (e.isFile()) await fsp.chmod(p, rw ? 0o666 : 0o444).catch(() => {});
      }
    };
    await walk(mirrorRoot(g));
  }

  const settled = () => queue(async () => {});
  const onChange = (policy, prev) => queue(() => reconcile(policy, prev));

  async function tick() {
    if (stopped) return;
    const policy = store.get();
    for (const g of policy.grants) {
      if (g.expires && g.expires <= Date.now()) { log({ action: 'expired', name: g.name }); remove(g.id); }
    }
    await queue(async () => { for (const g of store.get().grants) if (g.mode !== 'off') await syncGrant(g); });
    for (const r of requests.values()) if (!fs.existsSync(r.real)) finish(r, { granted: false, reason: 'The path no longer exists.' }, 'gone');
  }

  return Object.assign(ev, {
    check, add, setMode, setExpiry, remove, list, request, decide, listRequests, mirrorRoot, agentPath,
    syncNow: () => queue(async () => { for (const g of store.get().grants) if (g.mode !== 'off') await syncGrant(g); }),
    settled,
    async start() {
      stopped = false;
      store.on('change', onChange);
      await queue(() => reconcile(store.get(), null));
      timer = setInterval(() => { tick().catch(() => {}); }, tickMs);
      timer.unref?.();
    },
    async stop() {
      stopped = true;
      store.off('change', onChange);
      clearInterval(timer);
      await chain;
      // Flush agent edits on rw grants one last time.
      for (const g of store.get().grants) if (g.mode === 'rw') await syncGrant(g);
      for (const r of [...requests.values()]) finish(r, { granted: false, reason: 'IronHarness is shutting down.' }, 'shutdown');
    },
  });
}
