// Live mounts manager: applies policy.mounts to every running sandbox at /mnt/<name>.
// The privileged-in-userns work is done by mounthelper.py (new mount API via setns);
// see its header for the technique, the anti-tamper checks and the open-fd limitation:
//   Switching rw->ro or removing a mount does NOT revoke fds the agent already holds.
//   A file opened for writing while rw stays writable through that fd, and a cwd/fd
//   inside a removed (lazily detached) mount keeps working until closed.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HELPER = path.join(path.dirname(fileURLToPath(import.meta.url)), 'mounthelper.py');
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
// Never share these (or anything containing them, such as $HOME or /).
const SECRET_DIRS = ['.ssh', '.gnupg', '.aws', '.azure', '.kube', '.docker', '.password-store',
  '.config/gcloud', '.config/gh', '.openclaw', '.pi', '.claude', '.local/share/keyrings', '.mozilla',
  '.config/chromium', '.config/google-chrome'];
const SYSTEM_DIRS = ['/proc', '/sys', '/dev', '/run', '/boot', '/etc', '/root', '/var/lib', '/var/run'];

export const registryDir = paths => path.join(paths.run, 'sandboxes');

export function readStarttime(pid) {
  return fs.readFileSync(`/proc/${pid}/stat`, 'utf8').split(')').pop().trim().split(/\s+/)[19];
}

const real = p => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
const within = (p, dir) => p === dir || p.startsWith(dir.endsWith('/') ? dir : dir + '/');

/** Validate one policy entry. Returns { ok, name, host_path (realpath), mode, reason }. */
export function validateMount(m, paths, { home = os.homedir(), extraDeny = [] } = {}) {
  const out = { ok: false, name: m?.name, host_path: m?.host_path, mode: m?.mode };
  if (typeof m?.name !== 'string' || !NAME_RE.test(m.name)) return { ...out, reason: 'invalid name' };
  if (!['ro', 'rw', 'off'].includes(m.mode)) return { ...out, reason: 'invalid mode' };
  if (typeof m.host_path !== 'string' || !path.isAbsolute(m.host_path)) return { ...out, reason: 'host_path must be absolute' };
  let rp;
  try { rp = fs.realpathSync(m.host_path); } catch { return { ...out, reason: 'host_path does not exist' }; }
  if (!fs.statSync(rp).isDirectory()) return { ...out, reason: 'host_path is not a directory' };
  const deny = [real(paths.home), ...SECRET_DIRS.map(d => real(path.join(home, d))),
                ...SYSTEM_DIRS, ...extraDeny.map(real)];
  for (const d of deny) {
    for (const p of new Set([rp, path.resolve(m.host_path)])) {
      if (within(p, d)) return { ...out, reason: `host_path is inside protected ${d}` };
      if (within(d, p)) return { ...out, reason: `host_path contains protected ${d}` };
    }
  }
  return { ...out, ok: true, host_path: rp };
}

/** Split policy.mounts into the desired live set and refusals. */
export function desiredMounts(policy, paths, opts) {
  const desired = [], refused = [], seen = new Set();
  for (const m of policy.mounts || []) {
    if (m?.mode === 'off') { seen.add(m.name); continue; }
    const v = validateMount(m, paths, opts);
    if (v.ok && seen.has(v.name)) { refused.push({ ...v, ok: false, reason: 'duplicate name' }); continue; }
    seen.add(v.name);
    if (v.ok) desired.push({ name: v.name, host_path: v.host_path, mode: v.mode });
    else refused.push(v);
  }
  return { desired, refused };
}

function runHelper(req) {
  return new Promise((resolve, reject) => {
    const py = process.env.CAGE_PYTHON || 'python3';
    const child = execFile(py, ['-I', HELPER], { timeout: 20000 }, (err, stdout) => {
      let res;
      try { res = JSON.parse(stdout.trim().split('\n').pop()); } catch { return reject(err || new Error('mount helper: bad output')); }
      if (res.error) return reject(new Error(`mount helper: ${res.error}`));
      resolve(res);
    });
    child.stdin.end(JSON.stringify(req));
  });
}

function alive(sb) {
  try { return readStarttime(sb.pid) === sb.starttime; } catch { return false; }
}

/** Reconcile one sandbox with the current policy and log what happened. */
export async function applyMounts({ store, paths = store.paths, sandbox, opts }) {
  const { desired } = desiredMounts(store.get(), paths, opts);
  const res = await runHelper({ pid: sandbox.pid, starttime: sandbox.starttime, lock: sandbox.lock,
                                state: sandbox.state, desired });
  for (const e of res.events) {
    const { action, ...rest } = e;
    store.log({ type: 'mount', action: e.ok ? action : action === 'refused' ? 'refused' : `${action}-failed`,
                sandbox: sandbox.id, ...rest });
  }
  return res;
}

export function listSandboxes(paths) {
  let names = [];
  try { names = fs.readdirSync(registryDir(paths)); } catch { return []; }
  const out = [];
  for (const f of names) {
    if (!/^[0-9a-f]+\.json$/.test(f)) continue;
    try {
      const sb = JSON.parse(fs.readFileSync(path.join(registryDir(paths), f), 'utf8'));
      if (alive(sb)) out.push(sb);
    } catch {}
  }
  return out;
}

export function create({ store, paths = store.paths, pollMs = 2000, opts } = {}) {
  const queues = new Map();     // sandbox id -> promise chain (serialise per sandbox)
  const known = new Set();
  let refusedKeys = new Set(), watcher, timer, running = false;

  function reconcile(sb) {
    const prev = queues.get(sb.id) || Promise.resolve();
    const next = prev.then(() => alive(sb) ? applyMounts({ store, paths, sandbox: sb, opts }) : null)
      .catch(e => store.log({ type: 'mount', action: 'error', sandbox: sb.id, reason: e.message }));
    queues.set(sb.id, next);
    return next;
  }

  function logRefusals(policy) {
    const { refused } = desiredMounts(policy, paths, opts);
    const keys = new Set();
    for (const r of refused) {
      const k = JSON.stringify([r.name, r.host_path, r.mode, r.reason]);
      keys.add(k);
      if (!refusedKeys.has(k)) store.log({ type: 'mount', action: 'refused', name: r.name, host_path: r.host_path, mode: r.mode, reason: r.reason });
    }
    refusedKeys = keys;
  }

  function scan() {
    const live = listSandboxes(paths);
    const ids = new Set(live.map(s => s.id));
    for (const id of known) if (!ids.has(id)) { known.delete(id); queues.delete(id); }
    const fresh = live.filter(s => !known.has(s.id));
    fresh.forEach(s => known.add(s.id));
    return Promise.all(fresh.map(reconcile));
  }

  function onChange(policy) {
    if (!running) return;
    logRefusals(policy);
    return Promise.all(listSandboxes(paths).map(sb => { known.add(sb.id); return reconcile(sb); }));
  }

  return {
    start() {
      if (running) return;
      running = true;
      fs.mkdirSync(registryDir(paths), { recursive: true, mode: 0o700 });
      store.on('change', onChange);
      try { watcher = fs.watch(registryDir(paths), () => scan()); } catch {}
      timer = setInterval(scan, pollMs); timer.unref();
      logRefusals(store.get());
      return scan();
    },
    stop() {
      running = false;
      store.off('change', onChange);
      watcher?.close(); clearInterval(timer);
      return Promise.all(queues.values());
    },
    /** Running sandboxes with what is mounted in each. */
    list() {
      return listSandboxes(paths).map(sb => {
        let mounts = {};
        try { mounts = JSON.parse(fs.readFileSync(sb.state, 'utf8') || '{}'); } catch {}
        return { id: sb.id, pid: sb.pid, created: sb.created,
                 mounts: Object.entries(mounts).map(([name, m]) => ({ name, host_path: m.host_path, mode: m.mode })) };
      });
    },
    /** Force a reconcile of every running sandbox; resolves when done. */
    sync: () => onChange(store.get()),
  };
}
