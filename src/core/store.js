// Single owner of policy.json + log.jsonl. Emits 'change' (policy, prev) and 'log' (event).
// Everything the user controls lives in policy.json; the agent never touches it.
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';

// Paste sites, anonymous file drops and request catchers: places data goes to disappear.
// Blocked by default even if you later allow something broad. Remove one if you really want it.
export const DEFAULT_DENY = ['pastebin.com', '*.pastebin.com', 'paste.ee', 'hastebin.com', 'dpaste.org', 'ix.io', 'termbin.com', '0x0.st',
  'transfer.sh', 'file.io', 'anonfiles.com', '*.anonfiles.com', 'gofile.io', 'catbox.moe', 'webhook.site', '*.pipedream.net', '*.requestcatcher.com',
  'requestbin.com', '*.ngrok.io', '*.ngrok-free.app', '*.trycloudflare.com', '*.loca.lt', 'hooks.slack.com'];

export const DEFAULT_POLICY = {
  network: { enabled: true, lan_default: false, allow: [], deny: [...DEFAULT_DENY], temp: [], ports: [80, 443],
             upload_kb: 512, upload_window_min: 10, upload_overrides: {} },
  mcp: { servers: {} },
  // File grants: { id, name, host_path, kind: 'file'|'dir', mode: 'ro'|'rw'|'off', expires?, reason?, created }
  grants: [],
  // Which model the agent talks to. The API key is never stored here (see src/core/secrets.js).
  model: { provider: 'mock', id: 'ironharness-mock', base_url: null },
  // Voice input for pi (hold-to-dictate extension). Off until you turn it on. Keys are shared with the model providers.
  voice: { enabled: false, provider: 'openrouter', model: 'openai/whisper-large-v3', base_url: null, command: null, language: null, key: 'ctrl+n' },
  agent: { memory: '4g', cpus: 4, pids: 512 },
};

export function ihPaths(home = process.env.IRONHARNESS_HOME || path.join(os.homedir(), '.ironharness')) {
  return {
    home,
    policy: path.join(home, 'policy.json'),
    log: path.join(home, 'log.jsonl'),
    token: path.join(home, 'ui-token'),
    secrets: path.join(home, 'secrets.json'),
    run: path.join(home, 'run'),
    pidfile: path.join(home, 'run/host.pid'),
    hostLog: path.join(home, 'run/host.log'),
    hostInfo: path.join(home, 'run/host.json'),
    mcpSock: path.join(home, 'run/mcp.sock'),
    modelSock: path.join(home, 'run/model.sock'),
    piAgent: path.join(home, 'pi-agent'),
    workspace: path.join(home, 'workspace'),
    tools: path.join(home, 'tools'),           // persistent tools the agent installed itself, mounted at /ih/tools
    models: path.join(home, 'models'),          // speech models for local transcription (whisper.cpp)
    voice: path.join(home, 'voice'),            // scratch WAVs for local transcription commands, deleted right after
    voiceSock: path.join(home, 'run/voice.sock'),
    shares: path.join(home, 'shares'),         // mirrors of granted files, mounted at /mnt in the agent
    shareState: path.join(home, 'share-state'), // sync bookkeeping, never visible to the agent
    trash: path.join(home, 'trash'),            // files the agent deleted from a read-write grant
    backups: path.join(home, 'backups'),        // previous versions of your files, saved before the agent overwrote them
    conflicts: path.join(home, 'conflicts'),    // agent versions that lost a sync conflict
  };
}

export function createStore(paths = ihPaths()) {
  for (const d of [paths.home, paths.run, paths.piAgent, paths.tools, paths.workspace, paths.shares, paths.shareState, paths.trash, paths.backups, paths.conflicts])
    fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  // The agent (a different uid inside the container) must be able to write here.
  fs.chmodSync(paths.shares, 0o777);
  fs.chmodSync(paths.piAgent, 0o777);
  fs.chmodSync(paths.tools, 0o777);
  fs.chmodSync(paths.workspace, 0o777);
  const ev = new EventEmitter();
  ev.setMaxListeners(50);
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
  // Drop expired temp network entries lazily.
  function prune() {
    const now = Date.now();
    const before = policy.network.temp.length;
    policy.network.temp = policy.network.temp.filter(t => t.expires > now);
    return before !== policy.network.temp.length;
  }

  return Object.assign(ev, {
    paths,
    get() { if (prune()) save(); return structuredClone(policy); },
    // fn mutates a draft copy; the result is saved and broadcast.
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
