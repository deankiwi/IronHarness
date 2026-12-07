// Docker backend: image, internal network, gate relay, and the hardened `docker run` for the agent.
//
//   agent container --(ih-net, internal: no route out)--> gate --(host.docker.internal)--> host proxy
//
// The agent has no network of its own. Everything it can reach is decided by the host proxy.
import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../docker');
// IRONHARNESS_PREFIX gives a second install (or a test run) its own network and gate, so it can't repoint yours.
const PREFIX = process.env.IRONHARNESS_PREFIX || 'ih';
export const NETWORK = `${PREFIX}-net`;
export const GATE = `${PREFIX}-gate`;
export const GATE_ALIAS = 'gate';
const LABEL = 'ironharness';

const DOCKER = process.env.IRONHARNESS_DOCKER || 'docker';

function run(args, { input, timeout = 60_000 } = {}) {
  return new Promise((resolve, reject) => {
    const c = execFile(DOCKER, args, { timeout, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) return reject(Object.assign(new Error((stderr || err.message).trim().split('\n').slice(-3).join(' ')), { code: err.code, stdout, stderr }));
      resolve(stdout.trim());
    });
    if (input) c.stdin.end(input);
  });
}

export async function available() {
  try { await run(['info', '--format', '{{.ServerVersion}}'], { timeout: 15_000 }); return { ok: true }; }
  catch (e) {
    const missing = e.code === 'ENOENT';
    return { ok: false, reason: missing ? 'Docker is not installed (try OrbStack or Docker Desktop).' : 'Docker is installed but not running. Start OrbStack or Docker Desktop and try again.' };
  }
}

export function imageTag() {
  const h = crypto.createHash('sha256');
  for (const f of ['Dockerfile', 'gate.js', 'ih-voice.ts']) h.update(fs.readFileSync(path.join(DIR, f)));
  return `ironharness-agent:${h.digest('hex').slice(0, 12)}`;
}

export async function imageReady(tag = imageTag()) {
  try { await run(['image', 'inspect', tag, '--format', '{{.Id}}']); return true; } catch { return false; }
}

/** Build the agent image (needs the internet once). Streams build output to `out`. */
export function buildImage({ tag = imageTag(), out = process.stderr, args = [] } = {}) {
  return new Promise((resolve, reject) => {
    const c = spawn(DOCKER, ['build', '--tag', tag, ...args, DIR], { stdio: ['ignore', out === 'ignore' ? 'ignore' : 'inherit', out === 'ignore' ? 'ignore' : 'inherit'] });
    c.on('error', reject);
    c.on('exit', code => code === 0 ? resolve(tag) : reject(new Error(`docker build failed (exit ${code})`)));
  });
}

export async function ensureNetwork() {
  try { await run(['network', 'inspect', NETWORK]); return; } catch {}
  await run(['network', 'create', '--internal', '--driver', 'bridge', '--label', `${LABEL}=net`, NETWORK]);
}

/** The shared secret the agent presents to the host proxy; stable so restarts don't strand running agents. */
export const proxyToken = uiToken => crypto.createHash('sha256').update('ironharness-proxy:' + uiToken).digest('hex').slice(0, 32);

/** Start (or replace) the relay container that forwards the agent's proxy traffic to the host. */
export async function ensureGate({ port, tag = imageTag(), target = `host.docker.internal:${port}` } = {}) {
  await ensureNetwork();
  try {
    const info = JSON.parse(await run(['inspect', GATE]))[0];
    const ok = info.State?.Running && info.Config?.Labels?.['ih.target'] === target && info.Config?.Labels?.['ih.image'] === tag
      && info.NetworkSettings?.Networks?.[NETWORK];
    if (ok) return;
    await run(['rm', '-f', GATE]);
  } catch {}
  await run(['run', '-d', '--name', GATE, '--restart', 'unless-stopped', '--label', `${LABEL}=gate`, '--label', `ih.target=${target}`, '--label', `ih.image=${tag}`,
    '--read-only', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--memory', '128m', '--pids-limit', '64',
    '--add-host', 'host.docker.internal:host-gateway', '-e', `TARGET=${target}`, tag, 'node', '/opt/ih/gate.js']);
  await run(['network', 'connect', '--alias', GATE_ALIAS, NETWORK, GATE]);
}

export async function stopGate() { try { await run(['rm', '-f', GATE]); } catch {} }

/** Running agent containers: [{ id, name, started, status }] */
export async function listAgents() {
  try {
    const out = await run(['ps', '--filter', `label=${LABEL}=agent`, '--format', '{{.ID}}\t{{.Names}}\t{{.RunningFor}}\t{{.Status}}\t{{.Label "ih.workspace"}}']);
    return out.split('\n').filter(Boolean).map(l => { const [id, name, since, status, workspace] = l.split('\t'); return { id, name, since, status, workspace }; });
  } catch { return []; }
}

export async function stopAgents() {
  const agents = await listAgents();
  for (const a of agents) { try { await run(['rm', '-f', a.id]); } catch {} }
  return agents.length;
}

// Persistent, user-level tool installs. The root filesystem is read-only, so anything the agent
// installs (npm -g, pip --user, go install, cargo install, uv tool) goes under /ih/tools and stays.
export const TOOLS_DIR = '/ih/tools';
const TOOL_ENV = {
  NPM_CONFIG_PREFIX: `${TOOLS_DIR}/npm`, NPM_CONFIG_CACHE: `${TOOLS_DIR}/cache/npm`,
  PYTHONUSERBASE: `${TOOLS_DIR}/py`, PIP_CACHE_DIR: `${TOOLS_DIR}/cache/pip`, PIP_BREAK_SYSTEM_PACKAGES: '1',
  UV_CACHE_DIR: `${TOOLS_DIR}/cache/uv`, UV_TOOL_DIR: `${TOOLS_DIR}/uv/tools`, UV_TOOL_BIN_DIR: `${TOOLS_DIR}/bin`,
  GOPATH: `${TOOLS_DIR}/go`, GOCACHE: `${TOOLS_DIR}/cache/go`, CARGO_HOME: `${TOOLS_DIR}/cargo`, XDG_CACHE_HOME: `${TOOLS_DIR}/cache`,
};
const TOOL_PATH = [`${TOOLS_DIR}/bin`, `${TOOLS_DIR}/npm/bin`, `${TOOLS_DIR}/py/bin`, `${TOOLS_DIR}/go/bin`, `${TOOLS_DIR}/cargo/bin`,
  '/usr/local/sbin', '/usr/local/bin', '/usr/sbin', '/usr/bin', '/sbin', '/bin'].join(':');

// Image directories a host path must not be mounted over.
const RESERVED = /^\/(bin|boot|dev|etc|home|ih|lib\w*|mnt|opt|proc|root|run|sbin|sys|tmp|usr|var|workspace)?(\/|$)/;

/**
 * Where a host folder appears inside the container. A real project folder keeps its own absolute path
 * (so `/Users/me/proj/package.json` means the same file to you and to the agent, and pi's per-folder
 * session history stays stable). The built-in scratch workspace, or a path that would shadow image
 * directories, uses /workspace instead.
 */
export function workspaceMount(host, paths) {
  const same = host !== paths.workspace && !RESERVED.test(host);
  return { host, inside: same ? host : '/workspace' };
}

/**
 * Argument vector for the agent container. Everything not listed is denied: no network but the
 * gate, no capabilities, read-only root, no host mounts except workspace, /mnt mirrors and pi's config dir.
 */
export function agentArgs({ paths, tag = imageTag(), proxyToken: tok, workspace, limits = {}, interactive = false, cmd = ['pi'], env = {}, name, voiceKey } = {}) {
  const ws = workspaceMount(workspace || paths.workspace, paths);
  const proxy = `http://ih:${tok}@${GATE_ALIAS}:3128`;
  const e = {
    HOME: '/home/node', PI_CODING_AGENT_DIR: '/ih/pi-agent', PI_OFFLINE: '1', PI_SKIP_VERSION_CHECK: '1',
    // Tools the agent installs itself (via the proxy) land in /ih/tools, which persists across runs.
    ...TOOL_ENV, PATH: TOOL_PATH,
    HTTP_PROXY: proxy, HTTPS_PROXY: proxy, http_proxy: proxy, https_proxy: proxy, NO_PROXY: '', no_proxy: '',
    NODE_USE_ENV_PROXY: '1', LANG: 'C.UTF-8', ...(voiceKey ? { IH_VOICE_KEY: voiceKey } : {}), ...(process.env.TERM ? { TERM: process.env.TERM } : {}), ...env,
  };
  return ['run', '--rm', ...(interactive ? ['-it'] : ['-i']),
    '--name', name || `ih-agent-${crypto.randomBytes(3).toString('hex')}`, '--label', `${LABEL}=agent`, '--label', `ih.workspace=${ws.host}`, '--hostname', 'ironharness',
    '--network', NETWORK, '--user', '1000:1000',
    '--read-only', '--tmpfs', '/tmp:rw,nosuid,nodev,size=512m,mode=1777', '--tmpfs', '/home/node:rw,nosuid,nodev,size=256m,uid=1000,gid=1000,mode=0755',
    '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
    '--pids-limit', String(limits.pids || 512), '--memory', limits.memory || '4g', '--cpus', String(limits.cpus || 4),
    '-v', `${ws.host}:${ws.inside}`,
    '-v', `${paths.shares}:/mnt`, '-v', `${paths.piAgent}:/ih/pi-agent`, '-v', `${paths.tools}:${TOOLS_DIR}`,
    ...Object.entries(e).flatMap(([k, v]) => ['-e', `${k}=${v}`]),
    '-w', ws.inside, tag, ...cmd];
}

export const docker = run;
export const dockerBin = DOCKER;
