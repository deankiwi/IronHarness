// Host daemon: composes the policy store, egress proxy, MCP gateway, mock model,
// live mounts manager and web UI in one process. `cage up` runs this.
import fs from 'node:fs';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { cagePaths, createStore } from './core/store.js';
import { create as createProxy } from './proxy/index.js';
import { create as createMcp } from './mcp/index.js';
import { create as createModel } from './model/index.js';
import { create as createMounts } from './sandbox/mounts.js';
import { create as createUI } from './ui/index.js';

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

/** Names the phone can reach the Pi by: hostname, hostname.local and non-internal IPs. */
export function lanHosts() {
  const name = os.hostname().toLowerCase();
  // Skip container/k8s bridges; keep wifi, ethernet and VPNs such as tailscale.
  const ips = Object.entries(os.networkInterfaces())
    .filter(([ifc]) => !/^(cni|flannel|docker|veth|br-|virbr|kube|cali|lxc)/.test(ifc))
    .flatMap(([, as]) => as).filter(a => a && !a.internal && (a.family === 'IPv4' || a.family === 4)).map(a => a.address);
  return [...new Set([...ips, name, `${name}.local`])];
}

/**
 * startHost({ home, paths, port, lan, quiet }) -> { paths, store, proxy, mcp, model, mounts, ui, stop() }
 * Writes run/host.pid and run/host.json; refuses to start if another daemon owns the pidfile.
 */
export async function startHost({ paths, home, port, lan = false, modelScript } = {}) {
  paths = paths || cagePaths(home);
  const other = runningPid(paths);
  if (other && other !== process.pid) throw new Error(`pi-cage daemon already running (pid ${other})`);
  const store = createStore(paths);
  const proxy = createProxy({ store, paths });
  const mcp = createMcp({ store, paths });
  const model = createModel({ store, paths, script: modelScript });
  const mounts = createMounts({ store, paths });
  const ui = createUI({ store, paths, proxy, port, lan, allowHosts: lan ? lanHosts() : [], extras: { mcp, mounts } });

  const started = [];
  const stop = async () => {
    for (const m of started.reverse()) { try { await m.stop(); } catch {} }
    started.length = 0;
    for (const f of [paths.hostInfo, paths.pidfile]) {
      try { if (f !== paths.pidfile || runningPid(paths) === process.pid) fs.rmSync(f, { force: true }); } catch {}
    }
  };
  try {
    for (const m of [proxy, mcp, model, mounts, ui]) { await m.start(); started.push(m); }
  } catch (e) { await stop(); throw e; }

  fs.writeFileSync(paths.pidfile, String(process.pid) + '\n', { mode: 0o600 });
  const info = { pid: process.pid, port: ui.port, lan, url: ui.url, lanUrls: ui.lanUrls, started: Date.now() };
  fs.writeFileSync(paths.hostInfo, JSON.stringify(info, null, 2), { mode: 0o600 });
  store.log({ type: 'host', action: 'up', pid: process.pid, port: ui.port, lan });
  return { paths, store, proxy, mcp, model, mounts, ui, info, stop };
}

/** Foreground entry point with signal handling. */
export async function main({ lan = false, port } = {}) {
  const host = await startHost({ lan, port });
  console.log(`pi-cage up (pid ${process.pid}), home ${host.paths.home}`);
  console.log(`UI: ${host.ui.url}`);
  for (const u of host.ui.lanUrls) console.log(`LAN: ${u}`);
  if (lan) console.log('LAN mode: anyone on your network with the token can control the cage. Plain HTTP.');
  let stopping = false;
  const shutdown = async sig => {
    if (stopping) return;
    stopping = true;
    console.log(`\n${sig}: shutting down`);
    try { host.store.log({ type: 'host', action: 'down', signal: sig }); } catch {}
    const t = setTimeout(() => process.exit(1), 5000); t.unref();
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
    .catch(e => { console.error(`pi-cage: ${e.message}`); process.exit(1); });
}
