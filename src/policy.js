// What you have decided: ~/.ironharness/policy.json. Several sessions can run at once, so every
// read goes back to the file and every update is a read-modify-write.
import { EventEmitter } from 'node:events';
import fs from 'node:fs';

// Paste sites, anonymous file drops and request catchers: places data goes to disappear.
export const DEFAULT_DENY = ['pastebin.com', '*.pastebin.com', 'paste.ee', 'hastebin.com', 'dpaste.org', 'ix.io', 'termbin.com', '0x0.st',
  'transfer.sh', 'file.io', 'anonfiles.com', '*.anonfiles.com', 'gofile.io', 'catbox.moe', 'webhook.site', '*.pipedream.net', '*.requestcatcher.com',
  'requestbin.com', '*.ngrok.io', '*.ngrok-free.app', '*.trycloudflare.com', '*.loca.lt', 'hooks.slack.com'];

export const DEFAULTS = {
  // mode: off | locked | ask | open   (internet, for new agents; `ih --net` overrides per agent)
  // mac:  off | listed | ask | all    (services on this computer; `ih --mac` overrides per agent)
  // lan: internal sites (e.g. "*.corp.example.com") that may resolve to private addresses. Still allowed or asked as usual.
  // ca_certs: extra .pem files the sandbox should trust, on top of what this Mac trusts.
  network: { mode: 'ask', mac: 'ask', allow: [], lan: [], ca_certs: [], mac_ports: [], deny: DEFAULT_DENY, ports: [80, 443],
             upload_kb: 512, upload_window_min: 10, upload_overrides: {} },
  // Folders and files you chose to "always allow", per project: { "<project dir>": [{ path, mode }] }
  shares: {},
  // vocabulary: tell whisper this project's file names and recent names (this stays on the Mac).
  // correct:    null, or a model that fixes mishearings. It receives what you dictate: see README.
  voice: { model: 'ggml-small.en.bin', language: null, command: null, vocabulary: true, correct: null },
  limits: { memory: '4g', cpus: 4, pids: 512 },
  // pi extensions to load as well (paths under ~/.pi, or builtin:<name>). They run on your Mac.
  extensions: [],
  // Say at startup when pi, the sandbox image or installed tools have newer versions.
  updates: true,
  // Let the agent search earlier conversations about the same project.
  history: true,
  // Ask about folders and sites as soon as you name them in a message, not when the agent gets there.
  ask_early: true,
  // MCP servers you installed (/mcp install), run on this Mac from ~/.ironharness/mcp/<name>:
  // { "<name>": { command | url, source, hash, mode: ask|tell|allow, sensitive, tools, off, env, secrets } }
  mcp: {},
};

function merge(base, over) {
  for (const [k, v] of Object.entries(over || {}))
    base[k] = v && typeof v === 'object' && !Array.isArray(v) && base[k] && typeof base[k] === 'object' ? merge(base[k], v) : v;
  return base;
}

/** `who` is added to every log line, so a session can be picked out afterwards. */
export function createPolicy(paths, who = {}) {
  const ev = new EventEmitter();
  let last = structuredClone(DEFAULTS);
  let broken = null;
  function load() {
    try { last = merge(structuredClone(DEFAULTS), JSON.parse(fs.readFileSync(paths.policy, 'utf8'))); broken = null; }
    catch (e) {
      if (e.code === 'ENOENT') { last = structuredClone(DEFAULTS); broken = null; }
      else broken = `${paths.policy} can't be read (${e.message}). Fix it or delete it.`; // meanwhile keep the last good one
    }
    return structuredClone(last);
  }
  return Object.assign(ev, {
    paths,
    get: load,
    /** Why the file can't be used, or null. */
    problem() { load(); return broken; },
    update(fn) {
      const draft = load();
      // Writing now would replace your file with what we managed to read.
      if (broken) throw new Error(broken);
      fn(draft);
      const tmp = `${paths.policy}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(draft, null, 2) + '\n', { mode: 0o600 });
      fs.renameSync(tmp, paths.policy);
      last = draft;
      ev.emit('change', structuredClone(draft));
      return structuredClone(draft);
    },
    log(event) {
      try { fs.appendFileSync(paths.log, JSON.stringify({ ts: Date.now(), ...who, ...event }) + '\n', { mode: 0o600 }); } catch {}
    },
  });
}
