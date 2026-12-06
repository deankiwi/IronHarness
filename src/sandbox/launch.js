// Sandbox launcher: runs pi (or any cmd) inside bwrap with loopback-only network.
// The only way out is run/proxy.sock, bridged to 127.0.0.1:3128 by socat inside.
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { findBin, hasBin } from './bins.js';
import { applyMounts, registryDir, readStarttime } from './mounts.js';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const SANDBOX = {
  workspace: '/workspace',
  piAgent: '/cage/pi-agent',
  piRoot: '/opt/pi',
  proxySock: '/run/cage/proxy.sock',
  socat: '/run/cage/socat',
  home: '/home/agent',
  proxyUrl: 'http://127.0.0.1:3128',
};

// Inner wrapper: start the socat bridge, wait until it listens, wait for the
// launcher's go-ahead on fd 4 (sent after the initial mounts are in), then exec.
const INNER = `exec 3>&-
${SANDBOX.socat} TCP-LISTEN:3128,bind=127.0.0.1,fork,reuseaddr UNIX-CONNECT:${SANDBOX.proxySock} 2>/dev/null &
i=0
while ! grep -q ':0C38 00000000:0000 0A' /proc/net/tcp; do
  i=$((i+1)); [ $i -gt 500 ] && { echo "pi-cage: proxy bridge failed to start" >&2; exit 125; }
  sleep 0.01
done
read -r go <&4 && [ "$go" = go ] || exit 125
exec 4<&-
exec "$@"`;

/**
 * launch({ store, paths, piArgs, cmd, env, stdio, pi, limits, newSession })
 *   cmd:    argv to run instead of pi (resolved inside the sandbox's PATH)
 *   pi:     { root, bin } host dir with the pi install (ro at /opt/pi) and bin relative to it.
 *           Defaults: <repo>/vendor and node_modules/.bin/pi.
 *   limits: { memory: '2G', cpu: '200%', tasks: 512 } via `systemd-run --user --scope` if available.
 *   stdio:  'inherit' | 'pipe' | [in, out, err]
 * Returns { id, child, ready: Promise<{id,pid}>, exited: Promise<{code,signal}>, kill(sig) }.
 */
export function launch({ store, paths = store.paths, piArgs = [], cmd, env = {}, stdio = 'inherit',
                         pi = {}, limits = null, newSession = true } = {}) {
  if (!fs.existsSync(paths.proxySock)) throw new Error(`no proxy socket at ${paths.proxySock}; is the daemon up?`);
  const bwrap = findBin('bwrap');
  const socat = findBin('socat');
  const piRoot = pi.root ?? path.join(REPO, 'vendor');
  const piBin = pi.bin ?? 'node_modules/.bin/pi';
  const argv = cmd ?? [path.posix.join(SANDBOX.piRoot, piBin), ...piArgs];

  const id = crypto.randomBytes(6).toString('hex');
  const reg = registryDir(paths);
  fs.mkdirSync(reg, { recursive: true, mode: 0o700 });
  const files = {
    json: path.join(reg, `${id}.json`), lock: path.join(reg, `${id}.lock`),
    state: path.join(reg, `${id}.mounts.json`), passwd: path.join(reg, `${id}.passwd`),
  };
  const uid = process.getuid(), gid = process.getgid();
  fs.writeFileSync(files.passwd, `agent:x:${uid}:${gid}:agent:${SANDBOX.home}:/bin/sh\n`, { mode: 0o644 });

  const ro = (src, dst = src) => ['--ro-bind', src, dst];
  const roTry = (src, dst = src) => ['--ro-bind-try', src, dst];
  const sandboxEnv = {
    PATH: `${SANDBOX.piRoot}/node_modules/.bin:/usr/local/bin:/usr/bin:/bin`,
    HOME: SANDBOX.home, USER: 'agent', LANG: 'C.UTF-8',
    ...(process.env.TERM ? { TERM: process.env.TERM } : {}),
    HTTP_PROXY: SANDBOX.proxyUrl, HTTPS_PROXY: SANDBOX.proxyUrl,
    http_proxy: SANDBOX.proxyUrl, https_proxy: SANDBOX.proxyUrl,
    NO_PROXY: '', no_proxy: '',            // internal services are *.cage.internal via the proxy
    NODE_USE_ENV_PROXY: '1',
    PI_CODING_AGENT_DIR: SANDBOX.piAgent,
    PI_OFFLINE: '1',
    ...env,
  };

  const args = [
    '--unshare-all', '--unshare-user', '--disable-userns', '--die-with-parent',
    ...(newSession ? ['--new-session'] : []),
    '--uid', String(uid), '--gid', String(gid), '--hostname', 'cage',
    // Minimal read-only system.
    ...ro('/usr'), '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/bin', '/bin', '--symlink', 'usr/sbin', '/sbin',
    ...(fs.existsSync('/usr/lib64') ? ['--symlink', 'usr/lib64', '/lib64'] : []),
    ...roTry('/etc/ssl'), ...roTry('/etc/ca-certificates'), ...roTry('/etc/alternatives'),
    ...roTry('/etc/ld.so.cache'), ...roTry('/etc/localtime'), ...roTry('/etc/mime.types'),
    ...ro(files.passwd, '/etc/passwd'),
    '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp',
    // Host home is never mounted; the agent gets a throwaway one.
    '--tmpfs', '/home', '--dir', SANDBOX.home,
    // Live mounts land here. Read-only so the agent cannot plant symlinks/dirs.
    '--perms', '0755', '--tmpfs', '/mnt', '--remount-ro', '/mnt',
    // Proxy bridge: the socket file only (not run/, which also holds mcp/model sockets).
    '--tmpfs', '/run', '--dir', '/run/cage', ...ro(socat, SANDBOX.socat),
    '--bind', paths.proxySock, SANDBOX.proxySock,
    ...ro(piRoot, SANDBOX.piRoot),
    '--bind', paths.piAgent, SANDBOX.piAgent,
    '--bind', paths.workspace, SANDBOX.workspace,
    '--chdir', SANDBOX.workspace,
    '--clearenv', ...Object.entries(sandboxEnv).flatMap(([k, v]) => ['--setenv', k, String(v)]),
    '--info-fd', '3',
    '--', '/bin/sh', '-c', INNER, 'cage-init', ...argv,
  ];

  let file = bwrap, fullArgs = args;
  if (limits && hasBin('systemd-run')) {
    const p = [];
    if (limits.memory) p.push('-p', `MemoryMax=${limits.memory}`);
    if (limits.cpu) p.push('-p', `CPUQuota=${limits.cpu}`);
    if (limits.tasks) p.push('-p', `TasksMax=${limits.tasks}`);
    file = findBin('systemd-run');
    fullArgs = ['--user', '--scope', '--quiet', '--collect', ...p, '--', bwrap, ...args];
  }

  const std = Array.isArray(stdio) ? stdio.slice(0, 3) : [stdio, stdio, stdio];
  const child = spawn(file, fullArgs, { stdio: [...std, 'pipe', 'pipe'] });
  const info = child.stdio[3], gate = child.stdio[4];
  gate.on('error', () => {});

  const cleanup = () => { for (const f of Object.values(files)) fs.rmSync(f, { force: true }); };
  const exited = new Promise(res => child.on('exit', (code, signal) => { cleanup(); res({ code, signal }); }));

  const ready = new Promise((resolve, reject) => {
    let buf = '';
    const fail = err => { child.kill('SIGKILL'); reject(err); };
    child.once('error', fail);
    exited.then(r => reject(new Error(`sandbox exited before ready (code ${r.code})`)));
    info.on('data', async d => {
      buf += d;
      let pid;
      try { pid = JSON.parse(buf)['child-pid']; } catch { return; }
      info.removeAllListeners('data'); info.resume();
      try {
        const sandbox = { id, pid, starttime: readStarttime(pid), bwrapPid: child.pid,
                          created: Date.now(), lock: files.lock, state: files.state };
        fs.writeFileSync(files.json, JSON.stringify(sandbox), { mode: 0o600 });
        await applyMounts({ store, paths, sandbox });
        gate.end('go\n');
        resolve({ id, pid });
      } catch (e) { fail(e); }
    });
  });
  ready.catch(() => {});

  return { id, child, ready, exited, kill: (sig = 'SIGTERM') => child.kill(sig) };
}
