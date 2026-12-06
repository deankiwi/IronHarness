// Single owner of policy.json + log.jsonl. Emits 'change' (policy, prev).
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';

export const DEFAULT_POLICY = {
  network: { enabled: true, lan_default: true, allow: [], deny: [], temp: [], ports: [80, 443] },
  mcp: { servers: {} },
  mounts: [],
};

export function cagePaths(home = process.env.PI_CAGE_HOME || path.join(os.homedir(), '.local/share/pi-cage')) {
  return {
    home,
    policy: path.join(home, 'policy.json'),
    log: path.join(home, 'log.jsonl'),
    token: path.join(home, 'ui-token'),
    run: path.join(home, 'run'),
    // The proxy socket lives alone in its own dir; the sandbox bind-mounts the dir (not the
    // file) so a proxy restart's fresh socket is visible inside, and never the whole run/.
    egress: path.join(home, 'run/egress'),
    proxySock: path.join(home, 'run/egress/proxy.sock'),
    pidfile: path.join(home, 'run/host.pid'),
    hostLog: path.join(home, 'run/host.log'),
    hostInfo: path.join(home, 'run/host.json'),
    mcpSock: path.join(home, 'run/mcp.sock'),
    modelSock: path.join(home, 'run/model.sock'),
    piAgent: path.join(home, 'pi-agent'),
    workspace: path.join(home, 'workspace'),
  };
}

export function createStore(paths = cagePaths()) {
  for (const d of [paths.home, paths.run, paths.egress, paths.piAgent, paths.workspace].filter(Boolean)) fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  const ev = new EventEmitter();
  let policy = load();

  function load() {
    try { return merge(structuredClone(DEFAULT_POLICY), JSON.parse(fs.readFileSync(paths.policy, 'utf8'))); }
    catch (e) { if (e.code !== 'ENOENT') throw e; return structuredClone(DEFAULT_POLICY); }
  }
  function merge(base, over) {
    for (const [k, v] of Object.entries(over || {}))
      base[k] = v && typeof v === 'object' && !Array.isArray(v) && base[k] && typeof base[k] === 'object' ? merge(base[k], v) : v;
    return base;
  }
  function save() {
    const tmp = paths.policy + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(policy, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, paths.policy);
  }
  // Drop expired temp entries lazily.
  function prune() {
    const now = Date.now();
    const before = policy.network.temp.length;
    policy.network.temp = policy.network.temp.filter(t => t.expires > now);
    return before !== policy.network.temp.length;
  }

  return Object.assign(ev, {
    paths,
    get() { if (prune()) save(); return structuredClone(policy); },
    // fn mutates a draft copy; result is saved and broadcast.
    update(fn) {
      const prev = structuredClone(policy);
      const draft = structuredClone(policy);
      fn(draft);
      policy = draft; prune(); save();
      ev.emit('change', structuredClone(policy), prev);
      return structuredClone(policy);
    },
    reload() { const prev = policy; policy = load(); ev.emit('change', structuredClone(policy), prev); },
    log(event) {
      const line = JSON.stringify({ ts: Date.now(), ...event }) + '\n';
      fs.appendFileSync(paths.log, line, { mode: 0o600 });
      ev.emit('log', JSON.parse(line));
    },
    token() {
      try { return fs.readFileSync(paths.token, 'utf8').trim(); }
      catch { const t = crypto.randomBytes(24).toString('hex'); fs.writeFileSync(paths.token, t, { mode: 0o600 }); return t; }
    },
  });
}
