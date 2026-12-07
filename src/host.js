// Host daemon: policy store, egress proxy, file grants, MCP gateway, model gateway and web UI in
// one process. `ironharness up` runs this. The agent container (src/sandbox/docker.js) is started
// separately by `ironharness run` and can only reach these through the gate.
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ihPaths, createStore } from './core/store.js';
import { notify } from './core/notify.js';
import { create as createProxy } from './proxy/index.js';
import { create as createMcp } from './mcp/index.js';
import { create as createModel } from './model/index.js';
import { create as createFiles } from './files/index.js';
import { create as createVoice } from './voice/index.js';
import { create as createUI } from './ui/index.js';
import * as dk from './sandbox/docker.js';
import { buildId } from './core/build.js';

/** PID of a running daemon for these paths, or null (stale pidfiles are ignored). */
export function runningPid(paths) {
  let pid;
  try { pid = Number(fs.readFileSync(paths.pidfile, 'utf8').trim()); } catch { return null; }
  if (!pid) return null;
  try { process.kill(pid, 0); } catch (e) { if (e.code !== 'EPERM') return null; }
  return pid;
}

export function readInfo(paths) {
  try { return JSON.parse(fs.readFileSync(paths.hostInfo, 'utf8')); } catch { return null; }
}

/** Names this machine can be reached by on the LAN (for --lan). */
export function lanHosts() {
  const name = os.hostname().toLowerCase();
  const ips = Object.entries(os.networkInterfaces())
    .filter(([ifc]) => !/^(cni|flannel|docker|veth|br-|virbr|kube|cali|lxc|bridge|utun|awdl|llw|anpi)/.test(ifc))
    .flatMap(([, as]) => as).filter(a => a && !a.internal && (a.family === 'IPv4' || a.family === 4)).map(a => a.address);
  return [...new Set([...ips, name, `${name}.local`])];
}

const DEFAULT_PROXY_PORT = 7071;

// The gate container targets a fixed port so it survives daemon restarts; fall back to any free one.
const usablePort = pref => new Promise(res => {
  if (!pref) return res(0);
  const s = net.createServer().once('error', () => res(0)).listen(pref, '127.0.0.1', () => s.close(() => res(pref)));
});

/**
 * startHost({ home, paths, port, lan, docker, notifications, modelScript })
 * Writes run/host.pid and run/host.json; refuses to start if another daemon owns the pidfile.
 * docker: false skips the gate container (tests).
 */
export async function startHost({ paths, home, port, lan = false, modelScript, docker = true, notifications = false, proxyPort } = {}) {
  paths = paths || ihPaths(home);
  const other = runningPid(paths);
  if (other && other !== process.pid) throw new Error(`IronHarness is already running (pid ${other})`);
  const store = createStore(paths);
  const token = store.token();
  const auth = dk.proxyToken(token);

  const wantPort = await usablePort(proxyPort ?? (process.env.IRONHARNESS_PROXY_PORT !== undefined ? Number(process.env.IRONHARNESS_PROXY_PORT) : (docker ? DEFAULT_PROXY_PORT : 0)));
  const proxy = createProxy({ store, paths, auth, listen: { host: '127.0.0.1', port: wantPort } });
  const files = createFiles({ store, paths });
  const mcp = createMcp({ store, paths, files });
  const model = createModel({ store, paths, script: modelScript });
  const voice = createVoice({ store, paths });

  const ctx = {
    agents: () => dk.listAgents(),
    stopAgents: () => dk.stopAgents(),
    dockerStatus: async () => ({ ...(await dk.available()), image: await dk.imageReady().catch(() => false) }),
  };
  const ui = createUI({ store, paths, proxy, files, mcp, ctx, port, lan, allowHosts: lan ? lanHosts() : [] });

  const started = [];
  const stop = async () => {
    for (const m of started.reverse()) { try { await m.stop(); } catch {} }
    started.length = 0;
    for (const f of [paths.hostInfo, paths.pidfile]) {
      try { if (f !== paths.pidfile || runningPid(paths) === process.pid) fs.rmSync(f, { force: true }); } catch {}
    }
  };
  try {
    for (const m of [proxy, files, mcp, model, voice, ui]) { await m.start(); started.push(m); }
  } catch (e) { await stop(); throw e; }

  if (notifications) {
    files.on('request', r => notify('IronHarness: file request', `Agent wants ${r.mode === 'rw' ? 'read/write' : 'read'} access to ${path.basename(r.path)}`));
    proxy.on('pending', p => notify('IronHarness: network request', `Agent wants to reach ${p.host}`));
    proxy.on('alert', a => notify('IronHarness: heads up', a.message));
  }

  let dockerNote = null;
  if (docker) {
    try {
      const a = await dk.available();
      if (!a.ok) dockerNote = a.reason;
      else if (await dk.imageReady()) await dk.ensureGate({ port: proxy.port });
      else dockerNote = 'agent image not built yet (it is built on first `ironharness run`)';
    } catch (e) { dockerNote = `gate: ${e.message}`; }
  }

  fs.writeFileSync(paths.pidfile, String(process.pid) + '\n', { mode: 0o600 });
  const info = { pid: process.pid, port: ui.port, proxyPort: proxy.port, lan, url: ui.url, lanUrls: ui.lanUrls, build: buildId(), started: Date.now(), note: dockerNote };
  fs.writeFileSync(paths.hostInfo, JSON.stringify(info, null, 2), { mode: 0o600 });
  store.log({ type: 'host', action: 'up', pid: process.pid, port: ui.port, lan });
  return { paths, store, proxy, mcp, model, voice, files, ui, info, stop };
}

/** Foreground entry point with signal handling. */
export async function main({ lan = false, port, quiet = false } = {}) {
  const host = await startHost({ lan, port, notifications: true });
  if (!quiet) {
    console.log(`IronHarness up (pid ${process.pid}), home ${host.paths.home}`);
    console.log(`UI: ${host.ui.url}`);
    for (const u of host.ui.lanUrls) console.log(`LAN: ${u}`);
    if (host.info.note) console.log(`note: ${host.info.note}`);
  }
  let stopping = false;
  const shutdown = async sig => {
    if (stopping) return;
    stopping = true;
    console.log(`\n${sig}: shutting down`);
    try { host.store.log({ type: 'host', action: 'down', signal: sig }); } catch {}
    const t = setTimeout(() => process.exit(1), 8000); t.unref();
    await host.stop();
    process.exit(0);
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGHUP', () => host.store.reload());
  return host;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const pi = args.indexOf('--port');
  main({ lan: args.includes('--lan'), port: pi >= 0 ? Number(args[pi + 1]) : undefined })
    .catch(e => { console.error(`ironharness: ${e.message}`); process.exit(1); });
}
