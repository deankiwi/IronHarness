// The Docker sandbox for one session.
//
//   sandbox --(own internal network: no route out)--> gate --(host.docker.internal)--> proxy in your pi
//
// Both containers expect a heartbeat on stdin from this process and remove themselves when it
// stops, so nothing is left behind however pi exits (docker doesn't reliably pass on EOF).
import { execFile, execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { within } from './paths.js';

const DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../docker');
const DOCKER = process.env.IRONHARNESS_DOCKER || 'docker';
export const TOOLS_DIR = '/ih/tools';

export function docker(args, { input, timeout = 60_000 } = {}) {
  return new Promise((resolve, reject) => {
    const c = execFile(DOCKER, args, { timeout, maxBuffer: 256 * 1024 * 1024, encoding: 'buffer' }, (err, stdout, stderr) => {
      if (err) return reject(Object.assign(new Error((stderr.toString() || err.message).trim().split('\n').slice(-3).join(' ')), { code: err.code }));
      resolve(stdout);
    });
    c.stdin.on('error', () => {});
    c.stdin.end(input);
  });
}

export async function available() {
  try { await docker(['info', '--format', '{{.ServerVersion}}'], { timeout: 15_000 }); return { ok: true }; }
  catch (e) {
    return { ok: false, reason: e.code === 'ENOENT' ? 'Docker is not installed (try OrbStack or Docker Desktop).' : 'Docker is not running. Start OrbStack or Docker Desktop and try again.' };
  }
}

export function imageTag() {
  const h = crypto.createHash('sha256');
  for (const f of ['Dockerfile', 'gate.js', 'ih-forward']) h.update(fs.readFileSync(path.join(DIR, f)));
  return `ironharness-sandbox:${h.digest('hex').slice(0, 12)}`;
}

export async function imageReady(tag = imageTag()) {
  try { await docker(['image', 'inspect', tag, '--format', '{{.Id}}']); return true; } catch { return false; }
}

export function buildImage({ tag = imageTag(), args = [] } = {}) {
  return new Promise((resolve, reject) => {
    const c = spawn(DOCKER, ['build', '--tag', tag, ...args, DIR], { stdio: 'inherit' });
    c.on('error', reject);
    c.on('exit', code => code === 0 ? resolve(tag) : reject(new Error(`docker build failed (exit ${code})`)));
  });
}

// Every agent gets a network of its own, so one can't talk to another's containers.
async function ensureNetwork(name) {
  const exists = () => docker(['network', 'inspect', name, '-f', '{{.Internal}}']).then(b => b.toString().trim(), () => null);
  if (await exists() === null) {
    // Sweep up after sessions that were killed. Networks in use are never pruned, new ones are spared.
    await docker(['network', 'prune', '-f', '--filter', 'label=ironharness=net', '--filter', 'until=10m']).catch(() => {});
    await docker(['network', 'create', '--internal', '--label', 'ironharness=net', name]);
  }
  if (await exists() !== 'true') throw new Error(`docker network ${name} is not internal`);
}

const HARDEN = ['--read-only', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges'];

const BEAT_MS = 5000;

/** `docker run -i` kept in the foreground and fed a heartbeat; the container ends without one. */
function attached(name, args, ready) {
  return new Promise((resolve, reject) => {
    const child = spawn(DOCKER, ['run', '--rm', '-i', '--init', '--name', name, ...args], { stdio: ['pipe', 'pipe', 'pipe'], detached: true });
    let out = '', err = '', done = false;
    const timer = setTimeout(() => fail('timed out'), 30_000);
    const fail = why => { if (done) return; done = true; clearTimeout(timer); child.kill(); reject(new Error(`could not start ${name}: ${err.trim().split('\n').pop() || why}`)); };
    child.stderr.on('data', d => { err = (err + d).slice(-2000); });
    child.stdin.on('error', () => {});
    child.on('error', e => fail(e.message));
    child.on('exit', code => fail(`exit ${code}`));
    child.stdout.on('data', d => {
      if (done) return;
      out += d;
      if (!out.includes(ready)) return;
      done = true; clearTimeout(timer);
      const beat = setInterval(() => child.stdin.write('\n'), BEAT_MS);
      beat.unref();
      child.on('exit', () => clearInterval(beat));
      child.unref(); child.stdout.unref?.(); child.stderr.unref?.(); child.stdin.unref?.();
      resolve(child);
    });
  });
}

// The root filesystem is read-only; anything the agent installs for itself goes under /ih/tools.
const TOOL_ENV = {
  NPM_CONFIG_PREFIX: `${TOOLS_DIR}/npm`, NPM_CONFIG_CACHE: `${TOOLS_DIR}/cache/npm`,
  PYTHONUSERBASE: `${TOOLS_DIR}/py`, PIP_CACHE_DIR: `${TOOLS_DIR}/cache/pip`, PIP_BREAK_SYSTEM_PACKAGES: '1',
  UV_CACHE_DIR: `${TOOLS_DIR}/cache/uv`, UV_TOOL_DIR: `${TOOLS_DIR}/uv/tools`, UV_TOOL_BIN_DIR: `${TOOLS_DIR}/bin`,
  GOPATH: `${TOOLS_DIR}/go`, GOCACHE: `${TOOLS_DIR}/cache/go`, CARGO_HOME: `${TOOLS_DIR}/cargo`, XDG_CACHE_HOME: `${TOOLS_DIR}/cache`,
  // The image's own folders come first, so nothing installed later can pose as cat, sh or git.
  PATH: ['/usr/local/sbin', '/usr/local/bin', '/usr/sbin', '/usr/bin', '/sbin', '/bin',
    `${TOOLS_DIR}/bin`, `${TOOLS_DIR}/npm/bin`, `${TOOLS_DIR}/py/bin`, `${TOOLS_DIR}/go/bin`, `${TOOLS_DIR}/cargo/bin`].join(':'),
};

/**
 * Extra mounts that go on top of a writable folder, protecting what git would later run on your
 * Mac (hooks, and config such as core.fsmonitor). `.git` becomes a mount point of its own so it
 * can't be renamed out of the way and replaced.
 */
export function guards(dir) {
  const out = [];
  const real = p => { try { return fs.realpathSync(p) === p ? fs.statSync(p) : null; } catch { return null; } };
  const gitDir = g => {
    // git follows a `commondir` file to a different config (and so to commands it will run). A main
    // git dir has none, so give it one that points at itself and hold it read-only.
    try { fs.writeFileSync(path.join(g, 'commondir'), '.\n', { flag: 'wx' }); } catch { /* already there */ }
    const hooks = path.join(g, 'hooks');
    try { fs.mkdirSync(hooks); } catch { /* already there */ }
    for (const p of [hooks, path.join(g, 'commondir'), path.join(g, 'config'), path.join(g, 'config.worktree')]) if (real(p)) out.push([p, 'ro']);
    // Linked worktrees have pointer files of their own.
    let trees = [];
    try { trees = fs.readdirSync(path.join(g, 'worktrees')); } catch { /* none */ }
    for (const n of trees) {
      const tree = path.join(g, 'worktrees', n);
      if (!real(tree)?.isDirectory()) continue;
      out.push([tree, 'rw']);
      for (const f of ['commondir', 'gitdir', 'config.worktree']) if (real(path.join(tree, f))) out.push([path.join(tree, f), 'ro']);
    }
    // Submodules keep their own git dirs (possibly nested by name) under modules/.
    const walk = (d, depth) => {
      let names = [];
      try { names = fs.readdirSync(d); } catch { return; }
      for (const n of names) {
        const sub = path.join(d, n);
        if (!real(sub)?.isDirectory()) continue;
        if (real(path.join(sub, 'HEAD'))) { out.push([sub, 'rw']); gitDir(sub); } else if (depth < 3) walk(sub, depth + 1);
      }
    };
    walk(path.join(g, 'modules'), 0);
  };
  const dotGit = path.join(dir, '.git');
  const st = real(dotGit);
  if (st?.isDirectory()) {
    out.push([dotGit, 'rw']); gitDir(dotGit);
    const hooks = customHooks(dir);
    if (hooks && real(hooks)?.isDirectory()) out.push([hooks, 'ro']);
  }
  else if (st?.isFile()) out.push([dotGit, 'ro']); // a worktree's pointer: don't let it be repointed
  else if (real(path.join(dir, 'HEAD')) && real(path.join(dir, 'objects'))) gitDir(dir); // the folder is a git dir itself
  return out;
}

/** The repository's own hooks folder, if it keeps one among your files (husky and friends). */
function customHooks(dir) {
  let set;
  // `config --file` only reads that file; it runs nothing and follows no includes.
  try { set = execFileSync('git', ['config', '--file', path.join(dir, '.git/config'), '--get', 'core.hooksPath'], { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim(); }
  catch { return null; }
  if (!set) return null;
  let hooks = path.resolve(dir, set);
  // husky's .husky/_ only forwards to the scripts one level up.
  if (path.basename(hooks) === '_') hooks = path.dirname(hooks);
  return hooks !== dir && within(hooks, dir) ? hooks : null;
}

/** One session's sandbox. `mounts` are host paths that appear at the same path inside. */
export function createSandbox({ toolsDir, limits = {}, env = {}, tag = imageTag() }) {
  const id = crypto.randomBytes(3).toString('hex');
  const name = `ih-box-${id}`, gateName = `ih-gate-${id}`, network = `ih-net-${id}`;
  const mounts = new Map(); // host path -> 'ro' | 'rw'
  let gate = null, box = null, proxyUrl = null, target = null, startedKey = null, generation = 0;
  let active = 0, idle = [], lock = Promise.resolve();
  let wanted = [];                 // ports on your computer that should answer on the sandbox's localhost
  const forwarding = new Set();

  const mountKey = () => JSON.stringify([...mounts]);

  function runArgs() {
    const e = { HOME: '/home/node', ...TOOL_ENV, LANG: 'C.UTF-8', TERM: 'dumb',
      HTTP_PROXY: proxyUrl, HTTPS_PROXY: proxyUrl, http_proxy: proxyUrl, https_proxy: proxyUrl, NODE_USE_ENV_PROXY: '1',
      // localhost is the sandbox itself (its own dev servers); your computer is host.docker.internal.
      NO_PROXY: 'localhost,127.0.0.1,::1', no_proxy: 'localhost,127.0.0.1,::1',
      // Mounted files show up with another owner id; without this git refuses to work.
      GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'safe.directory', GIT_CONFIG_VALUE_0: '*', ...env };
    const vols = [];
    // Parents before children, so a narrower mount lands on top of a wider one.
    for (const [p, mode] of [...mounts].sort((a, b) => a[0].length - b[0].length)) {
      vols.push('-v', `${p}:${p}${mode === 'ro' ? ':ro' : ''}`);
      if (mode === 'rw') for (const [g, m] of guards(p)) if (!mounts.has(g)) vols.push('-v', `${g}:${g}${m === 'ro' ? ':ro' : ''}`);
    }
    return ['--label', 'ironharness=box', '--hostname', 'ironharness', '--network', network, '--add-host', 'host.docker.internal:127.0.0.1', '--user', '1000:1000', ...HARDEN,
      '--tmpfs', '/tmp:rw,exec,nosuid,nodev,size=1g,mode=1777', '--tmpfs', '/home/node:rw,exec,nosuid,nodev,size=512m,uid=1000,gid=1000,mode=0755',
      '--pids-limit', String(limits.pids || 512), '--memory', limits.memory || '4g', '--cpus', String(limits.cpus || 4),
      ...vols, '-v', `${toolsDir}:${TOOLS_DIR}`,
      '--env-file', envFile(e),
      tag, 'bash', '-c', 'echo ready; while read -r -t 60 _; do :; done'];
  }

  // The proxy password and your git identity must not show up in `ps`, so they go through a private
  // file that is deleted once the container is up.
  let envDir = null;
  function envFile(vars) {
    envDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ih-env-'));
    const file = path.join(envDir, 'env');
    fs.writeFileSync(file, Object.entries(vars).map(([k, v]) => `${k}=${String(v).replace(/[\r\n]+/g, ' ')}`).join('\n') + '\n', { mode: 0o600 });
    return file;
  }
  const dropEnvFile = () => { if (envDir) fs.rmSync(envDir, { recursive: true, force: true }); envDir = null; };

  const removeBox = async () => {
    const old = box; box = null; startedKey = null;
    if (!old) return;
    await docker(['rm', '-f', `${name}-${generation}`]).catch(() => {});
  };

  const alive = c => c && c.exitCode === null && c.signalCode === null;

  // The gate starts on the default bridge (so it can reach the host), then joins the internal network.
  async function startGate() {
    await ensureNetwork(network);
    await docker(['rm', '-f', gateName]).catch(() => {});
    gate = await attached(gateName, ['--label', 'ironharness=gate', ...HARDEN, '--memory', '128m', '--pids-limit', '64',
      '--add-host', 'host.docker.internal:host-gateway', '-e', `TARGET=${target}`, tag, 'node', '/opt/ih/gate.js'], 'ready');
    await docker(['network', 'connect', network, gateName]);
  }

  // Make localhost:<port> inside match `wanted`. If something in the sandbox already holds a port,
  // that wins and the forwarder gives up.
  async function syncForwards() {
    const inBox = (script, port) => docker(['exec', `${name}-${generation}`, 'bash', '-c', script, 'ih', String(port)]).catch(() => {});
    for (const port of [...forwarding]) {
      if (wanted.includes(port)) continue;
      await inBox('pkill -f "ih-forward --listen $1\\$"', port);
      forwarding.delete(port);
    }
    for (const port of wanted) {
      if (forwarding.has(port)) continue;
      await inBox('log=/tmp/.ih-forward-$1.log; setsid ih-forward --listen "$1" >$log 2>&1 </dev/null & for i in $(seq 60); do [ -s $log ] && break; sleep 0.05; done', port);
      forwarding.add(port);
    }
  }

  // (Re)start the sandbox if it isn't running with the current mounts. Waits for running commands.
  function ensure() {
    const run = lock.then(async () => {
      // Either container can have gone (Mac slept past the heartbeat, Docker restarted).
      if (target && !alive(gate)) await startGate();
      if (alive(box) && startedKey === mountKey()) return;
      if (active) await new Promise(r => idle.push(r));
      await removeBox();
      const key = mountKey();
      generation++;
      try { box = await attached(`${name}-${generation}`, runArgs(), 'ready'); }
      finally { dropEnvFile(); }
      startedKey = key;
      forwarding.clear();
      await syncForwards();
    });
    lock = run.catch(() => {});
    return run;
  }

  async function use(fn, signal) {
    // A restart waits for running commands; Esc must still be able to give up on that wait.
    let onAbort;
    const gaveUp = new Promise((_, reject) => { onAbort = () => reject(new Error('aborted')); signal?.addEventListener('abort', onAbort, { once: true }); });
    try { await Promise.race([ensure(), gaveUp]); }
    finally { signal?.removeEventListener('abort', onAbort); }
    if (signal?.aborted) throw new Error('aborted');
    active++;
    try { return await fn(`${name}-${generation}`); }
    finally { if (--active === 0) { idle.forEach(r => r()); idle = []; } }
  }

  return {
    name,
    mounts,
    /** Is this path visible inside because of a mount? Returns the mode, or null. */
    modeOf(p) {
      let best = null;
      for (const [m, mode] of mounts) if (within(p, m) && (!best || m.length > best[0].length)) best = [m, mode];
      return best && best[1];
    },
    share(p, mode) { mounts.set(p, mode); },
    /** Which ports on your computer appear on the sandbox's own localhost. */
    forward(ports) {
      wanted = [...ports];
      const run = lock.then(() => alive(box) ? syncForwards() : null);
      lock = run.catch(() => {});
      return run;
    },
    unshare(p) { return mounts.delete(p); },

    /** Connect the network: everything goes to the proxy on this Mac's `port`, authenticated by `token`. */
    async start({ port, token, to = `host.docker.internal:${port}` }) {
      proxyUrl = `http://ih:${token}@${gateName}:3128`;
      target = to;
      await ensure();
    },

    /** Run a program in the sandbox and collect its output (used for file reads and writes). */
    run(argv, { input, cwd } = {}) {
      return use(box => docker(['exec', '-i', ...(cwd ? ['-w', cwd] : []), box, ...argv], { input, timeout: 120_000 }));
    },

    /** Run a shell command, streaming output. Abort and timeout kill the whole process group inside. */
    shell(command, cwd, { onData, signal, timeout } = {}) {
      return use(box => new Promise((resolve, reject) => {
        if (signal?.aborted) return reject(new Error('aborted'));
        const pidfile = `/tmp/.ih-${crypto.randomBytes(6).toString('hex')}`;
        const child = spawn(DOCKER, ['exec', '-i', '-w', cwd, box, 'setsid', '-w', 'bash', '-c',
          `echo $$ > ${pidfile}; bash -c "$1"; s=$?; rm -f ${pidfile}; exit $s`, 'ih', command], { stdio: ['ignore', 'pipe', 'pipe'] });
        let why = null;
        const kill = reason => {
          why = reason;
          docker(['exec', box, 'bash', '-c', `kill -KILL -- -"$(cat ${pidfile})"; rm -f ${pidfile}`]).catch(() => {}).finally(() => setTimeout(() => child.kill(), 500));
        };
        const timer = timeout ? setTimeout(() => kill(`timeout:${timeout}`), timeout * 1000) : null;
        const onAbort = () => kill('aborted');
        signal?.addEventListener('abort', onAbort, { once: true });
        child.stdout.on('data', d => onData?.(d));
        // After a kill, setsid grumbles about its child; that isn't the command's output.
        child.stderr.on('data', d => { if (!why) onData?.(d); });
        child.on('error', reject);
        child.on('close', code => {
          clearTimeout(timer); signal?.removeEventListener('abort', onAbort);
          if (why) reject(new Error(why)); else resolve({ exitCode: code });
        });
      }), signal);
    },

    async stop() {
      const g = gate; gate = null; target = null;
      await removeBox();
      if (g) await docker(['rm', '-f', gateName]).catch(() => {});
      await docker(['network', 'rm', network]).catch(() => {});
    },
  };
}
