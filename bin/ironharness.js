#!/usr/bin/env node
// IronHarness CLI. Policy changes go through the daemon's Bearer-token API so the daemon
// stays the single writer of policy.json.
import { spawn, execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ihPaths, createStore } from '../src/core/store.js';
import { runningPid, readInfo } from '../src/host.js';
import { cleanPath } from '../src/files/index.js';
import * as dk from '../src/sandbox/docker.js';
import { buildId } from '../src/core/build.js';

const HOST_JS = fileURLToPath(new URL('../src/host.js', import.meta.url));
const paths = ihPaths();
const tty = process.stdout.isTTY;
const c = (n, s) => tty ? `\x1b[${n}m${s}\x1b[0m` : s;
const bold = s => c(1, s), dim = s => c(2, s), green = s => c(32, s), red = s => c(31, s), yellow = s => c(33, s);

const USAGE = `${bold('IronHarness')}: run an AI coding agent in a box you control.

${bold('Everyday')}
  ironharness run [dir] [-- pi args]   start the agent (starts everything else if needed).
                                       dir = project folder (default: the current folder). It appears in the box at the
                                       same path, so paths you paste or drag in just work
  ironharness run -- --resume          pick an earlier session in this folder to go back to (-- -c = the last one)
  ironharness ui                       open the control panel (approve requests, flip access on/off)
  ironharness share <path> [--rw]      give the agent a file or folder right now (read-only unless --rw)
  ironharness unshare <name>           take it back
  ironharness panic                    network off, all shares off, agent stopped

${bold('Setup')}
  ironharness start | stop | status    background service
  ironharness doctor                   check Docker, the image and the service
  ironharness build                    (re)build the agent image
  ironharness voice on|off|status|use  dictate into pi: press ctrl+n in pi to start, again to stop
  ironharness model [use <provider> [id]] | key <provider> | clear <provider>
                                       providers: anthropic openai openrouter ollama custom mock

${bold('Control')}
  ironharness files                    list shares (alias: shares)
  ironharness mode <name> ro|rw|off    change a share live
  ironharness requests                 pending requests from the agent
  ironharness approve <id> [--rw] [--minutes N] | deny <id>
  ironharness allow <host> [--minutes N] | block <host>
  ironharness net on|off               network kill switch
  ironharness mcp add <name> -- <cmd...> | enable|disable <name> [tool] | rm <name>
  ironharness logs [-f] [-n 50]        audit log
  ironharness shell                    open a shell in a fresh agent container

Alias: ${bold('ih')}`;

const die = (msg, code = 1) => { console.error(`${red('ironharness:')} ${msg}`); process.exit(code); };

function takeFlag(args, name, hasValue = false) {
  const i = args.indexOf(name);
  if (i < 0) return hasValue ? undefined : false;
  const [, v] = args.splice(i, hasValue ? 2 : 1);
  if (hasValue && v === undefined) die(`${name} needs a value`);
  return hasValue ? v : true;
}

const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitFor(fn, ms = 10000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { const v = await fn(); if (v) return v; await sleep(100); }
  return null;
}

function daemonInfo() {
  const pid = runningPid(paths), info = readInfo(paths);
  return pid && info && info.pid === pid ? info : null;
}

async function ensureDaemon({ quiet = false } = {}) {
  let info = daemonInfo();
  // The service was started from older code than what is installed now: restart it (unless an agent is mid-run).
  if (info && info.build !== buildId()) {
    if ((await dk.listAgents()).length) { if (!quiet) console.error(yellow('note: the service is running older code; it will restart once no agent is running.')); return info; }
    if (!quiet) console.error(dim('IronHarness was updated; restarting the service…'));
    try { process.kill(info.pid, 'SIGTERM'); } catch {}
    await waitFor(() => !runningPid(paths), 10000);
    info = null;
  }
  if (info) return info;
  createStore(paths);
  const out = fs.openSync(paths.hostLog, 'a', 0o600);
  const child = spawn(process.execPath, [HOST_JS], { detached: true, stdio: ['ignore', out, out] });
  child.unref();
  fs.closeSync(out);
  info = await waitFor(() => { const i = readInfo(paths); return i?.pid === child.pid && runningPid(paths) === child.pid && i; }, 15000);
  if (!info) {
    let why = ''; try { why = fs.readFileSync(paths.hostLog, 'utf8').trim().split('\n').pop(); } catch {}
    die(`the service did not start${why ? `: ${why}` : ''}\n  (log: ${paths.hostLog}; if a stale copy is holding the port, run: pkill -f src/host.js)`);
  }
  if (!quiet) console.error(dim(`IronHarness service started (pid ${info.pid})`));
  return info;
}

const token = () => fs.readFileSync(paths.token, 'utf8').trim();

async function api(method, p, body) {
  const info = daemonInfo();
  if (!info) die('IronHarness is not running. Start it with `ironharness start`.');
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const req = http.request({ host: '127.0.0.1', port: info.port, path: p, method,
      headers: { authorization: `Bearer ${token()}`, ...(data ? { 'content-type': 'application/json' } : {}) } }, res => {
      let b = ''; res.on('data', x => b += x);
      res.on('end', () => {
        let json; try { json = JSON.parse(b); } catch {}
        if (res.statusCode >= 400) reject(new Error(json?.error || b || `HTTP ${res.statusCode}`));
        else resolve(json);
      });
    });
    req.on('error', reject);
    req.end(data);
  });
}
const post = (p, body) => api('POST', p, body);

function openUrl(url) {
  if (process.platform === 'darwin') execFile('open', [url], () => {});
  else execFile('xdg-open', [url], () => {});
}

const modeLabel = m => m === 'rw' ? yellow('read+write') : m === 'ro' ? green('read-only') : dim('off');
const ago = ts => { const s = Math.round((Date.now() - ts) / 1000); return s < 90 ? `${s}s ago` : s < 5400 ? `${Math.round(s / 60)}m ago` : `${Math.round(s / 3600)}h ago`; };

const commands = {
  async start(args) {
    const info = await ensureDaemon({ quiet: true });
    console.log(`${green('●')} IronHarness is running`);
    console.log(`  control panel: ${info.url.replace(/\?token=.*/, '')}   (${dim('ironharness ui')} opens it)`);
    if (info.note) console.log(`  ${yellow('note:')} ${info.note}`);
    if (!args.includes('--no-open')) openUrl(info.url);
  },
  async up(args) { return commands.start(args); },

  async stop() {
    const pid = runningPid(paths);
    if (!pid) return console.log('not running');
    await dk.stopAgents().catch(() => {});
    process.kill(pid, 'SIGTERM');
    if (!await waitFor(() => !runningPid(paths), 8000)) { process.kill(pid, 'SIGKILL'); await waitFor(() => !runningPid(paths), 2000); }
    console.log(`stopped (pid ${pid})`);
  },
  async down() { return commands.stop(); },

  async status() {
    const info = daemonInfo();
    if (!info) { console.log(`${red('●')} not running (home ${paths.home})\n  start it with: ironharness start`); return 3; }
    const s = await api('GET', '/api/state');
    const n = s.policy.network;
    console.log(`${green('●')} running (pid ${info.pid})   ${dim(info.url.replace(/\?token=.*/, ''))}`);
    console.log(`  agent:   ${s.agents.length ? green(`${s.agents.length} running`) : dim('not running')}`);
    console.log(`  model:   ${s.model.provider}${s.model.provider === 'mock' ? yellow(' (fake; see `ironharness model`)') : ` / ${s.model.id}`}`);
    console.log(`  network: ${n.enabled ? 'on' : red('OFF')}; allowed: ${[...n.allow, ...n.temp.map(t => t.host + ' (temp)')].join(', ') || dim('nothing yet')}`);
    for (const g of s.grants) console.log(`  share:   ${g.agent_path}  ${modeLabel(g.mode)}  ${dim(g.host_path)}`);
    if (s.requests.length) console.log(`  ${yellow('waiting for you:')} ${s.requests.map(r => `${path.basename(r.path)} (${r.mode})`).join(', ')}  → ironharness ui`);
    if (s.pending.length) console.log(`  ${yellow('network waiting:')} ${s.pending.map(p => p.host).join(', ')}`);
  },

  async ui(args) {
    const info = await ensureDaemon();
    if (args.includes('--print')) return console.log(info.url);
    console.log(info.url.replace(/\?token=.*/, ''));
    openUrl(info.url);
  },

  async doctor() {
    let bad = 0;
    const row = (ok, label, hint = '') => { console.log(`${ok ? green('✓') : red('✗')} ${label}${hint ? dim('  ' + hint) : ''}`); if (!ok) bad++; };
    const a = await dk.available();
    row(a.ok, 'Docker is running', a.ok ? '' : a.reason);
    if (a.ok) {
      row(await dk.imageReady(), 'agent image built', `ironharness build  (${dk.imageTag()})`);
      try { const r = await dk.docker(['inspect', '-f', '{{.State.Running}}', dk.GATE]); row(r === 'true', 'gate relay running', 'starts with the service'); } catch { row(false, 'gate relay running', 'starts with the service once the image exists'); }
      try { const r = await dk.docker(['network', 'inspect', dk.NETWORK, '-f', '{{.Internal}}']); row(r === 'true', `network ${dk.NETWORK} has no route out`); } catch { row(false, `network ${dk.NETWORK}`, 'created on first run'); }
    }
    row(!!daemonInfo(), 'IronHarness service running', 'ironharness start');
    process.exit(bad ? 1 : 0);
  },

  async build(args) {
    const a = await dk.available(); if (!a.ok) die(a.reason);
    console.error('Building the agent image (needs internet; takes a minute the first time)…');
    await dk.buildImage({ args: args.includes('--pull') ? ['--pull', '--no-cache'] : [] });
    console.error(green('done'));
  },

  async run(args) {
    const dd = args.indexOf('--');
    const piArgs = dd >= 0 ? args.slice(dd + 1) : [];
    const own = dd >= 0 ? args.slice(0, dd) : args;
    const wsFlag = takeFlag(own, '--workspace', true);
    const dirArg = wsFlag || own.find(a => !a.startsWith('-'));
    const a = await dk.available(); if (!a.ok) die(a.reason);
    const info = await ensureDaemon();
    const tag = dk.imageTag();
    if (!await dk.imageReady(tag)) { console.error('First run: building the agent image (needs internet, about a minute)…'); await dk.buildImage({ tag }); }
    await dk.ensureGate({ port: info.proxyPort, tag });

    const store = createStore(paths);
    const policy = store.get();
    // Default to the folder you ran this in, mounted at the same path in the box.
    // From a place that can't be shared (your home folder, ~/.ssh, /) fall back to the scratch workspace.
    const { create } = await import('../src/files/index.js');
    let workspace = paths.workspace, scratchWhy = null;
    const wanted = path.resolve(cleanPath(dirArg || process.cwd()));
    try { workspace = create({ store, paths }).check(wanted).real; }
    catch (e) { if (dirArg) die(e.message); scratchWhy = e.message; }
    if (!fs.statSync(workspace).isDirectory()) die('the workspace must be a folder');
    const { writeConfig, PI_ARGS } = await import('../src/pi/config.js');
    writeConfig(paths, { model: policy.model });

    const interactive = !!process.stdin.isTTY && !!process.stdout.isTTY;
    const others = (await dk.listAgents()).filter(a => a.workspace === workspace);
    if (others.length && interactive) console.error(yellow(`note: ${others.length} other agent(s) already work in this folder; they edit the same files, so keep them on different tasks.`));
    const dargs = dk.agentArgs({ paths, tag, proxyToken: dk.proxyToken(token()), workspace, limits: policy.agent, interactive, voiceKey: policy.voice.key, cmd: ['pi', ...PI_ARGS, ...piArgs] });
    if (interactive) {
      console.error(`${bold('IronHarness')}  workspace: ${workspace === paths.workspace ? dim('scratch (' + paths.workspace + ')' + (scratchWhy ? ` — ${scratchWhy}; cd into a project folder` : '')) : bold(dk.workspaceMount(workspace, paths).inside)}   model: ${policy.model.provider === 'mock' ? yellow('FAKE mock model; run `ironharness model` to connect a real one') : policy.model.provider + '/' + policy.model.id}`);
      console.error(dim(`  control panel: ${info.url.replace(/\?token=.*/, '')}  (ironharness ui)\n`));
    }
    process.on('SIGINT', () => {});
    const child = spawn(dk.dockerBin, dargs, { stdio: 'inherit' });
    process.on('SIGTERM', () => child.kill('SIGTERM'));
    return new Promise(res => child.on('exit', (code, sig) => res(sig ? 128 + (os.constants.signals[sig] || 1) : code ?? 1)));
  },

  async voice(args) {
    const sub = args[0] || 'status';
    const info = await ensureDaemon({ quiet: true });
    if (info.build !== buildId()) die('the background service is running older code and an agent is still running. Close the agent (or run `ironharness stop`), then try again.');
    if (sub === 'on' || sub === 'off') { await post('/api/voice', { enabled: sub === 'on' }); console.log(`voice ${sub === 'on' ? green('on') : 'off'} (applies to the next ${bold('ironharness run')})`); }
    else if (sub === 'use') {
      const prov = args[1]; if (!['local', 'openrouter', 'openai'].includes(prov)) die('usage: ironharness voice use local|openrouter|openai   (custom/command: use the control panel)');
      await post('/api/voice', { provider: prov }); console.log(`transcription: ${green(prov)}`);
    } else if (sub !== 'status') die('usage: ironharness voice on|off|status|use <local|openrouter|openai>');
    const v = (await api('GET', '/api/state')).voice;
    console.log(`voice:    ${v.enabled ? green('on') : 'off'}   key in pi: ${bold(v.key_combo)}`);
    console.log(`provider: ${v.provider === 'command' ? 'local command: ' + v.command : v.provider + ' / ' + v.model}${!['command', 'local'].includes(v.provider) && !v.apikey ? red('   (no API key: ironharness model key ' + v.provider + ')') : ''}`);
    if (v.enabled) { try { await new Promise((res, rej) => execFile('ffmpeg', ['-version'], e => e ? rej(e) : res())); } catch { console.log(yellow('ffmpeg not found on this Mac (needed to record): brew install ffmpeg')); } }
  },

  async shell(args) {
    const a = await dk.available(); if (!a.ok) die(a.reason);
    const info = await ensureDaemon();
    const tag = dk.imageTag();
    if (!await dk.imageReady(tag)) die('image not built yet; run `ironharness build`');
    await dk.ensureGate({ port: info.proxyPort, tag });
    const dargs = dk.agentArgs({ paths, tag, proxyToken: dk.proxyToken(token()), workspace: paths.workspace, interactive: !!process.stdin.isTTY, cmd: ['bash', ...args] });
    return new Promise(res => spawn(dk.dockerBin, dargs, { stdio: 'inherit' }).on('exit', code => res(code ?? 1)));
  },

  // ---- files ----
  async share(args) {
    const rw = takeFlag(args, '--rw'); takeFlag(args, '--ro');
    const name = takeFlag(args, '--name', true), minutes = takeFlag(args, '--minutes', true);
    if (!args[0]) die('usage: ironharness share <path> [--rw] [--minutes N] [--name n]');
    await ensureDaemon({ quiet: true });
    const r = await post('/api/grants', { op: 'add', host_path: path.resolve(cleanPath(args[0])), mode: rw ? 'rw' : 'ro', ...(name ? { name } : {}), ...(minutes ? { minutes: Number(minutes) } : {}) });
    console.log(`${green('shared')} ${r.grant.host_path}  →  ${bold(r.grant.agent_path)}  (${modeLabel(r.grant.mode)}${minutes ? `, for ${minutes} min` : ''})`);
  },
  async unshare(args) {
    const g = await findGrant(args[0]);
    await post('/api/grants', { op: 'remove', id: g.id });
    console.log(`removed ${g.agent_path}`);
  },
  async mode(args) {
    if (!['ro', 'rw', 'off'].includes(args[1])) die('usage: ironharness mode <name> ro|rw|off');
    const g = await findGrant(args[0]);
    await post('/api/grants', { op: 'mode', id: g.id, mode: args[1] });
    console.log(`${g.agent_path} is now ${modeLabel(args[1])}`);
  },
  async files() {
    const s = await api('GET', '/api/state');
    if (!s.grants.length) return console.log('Nothing is shared. `ironharness share <path>` or let the agent ask.');
    for (const g of s.grants) {
      const st = g.status;
      console.log(`${bold(g.agent_path)}  ${modeLabel(g.mode)}  ${dim(g.host_path)}${g.expires ? dim(`  expires in ${Math.max(1, Math.round((g.expires - Date.now()) / 60000))} min`) : ''}${st?.error ? red('  ' + st.error) : st ? dim(`  ${st.files} files`) : ''}`);
    }
  },
  async shares() { return commands.files(); },

  async requests() {
    const s = await api('GET', '/api/state');
    if (!s.requests.length && !s.pending.length) return console.log('Nothing waiting for you.');
    for (const r of s.requests) console.log(`${yellow('file')}  ${r.id}  ${r.path}  wants ${r.mode === 'rw' ? 'read+write' : 'read-only'}${r.reason ? `  "${r.reason}"` : ''}  ${dim(ago(r.ts))}`);
    for (const p of s.pending) console.log(`${yellow('net ')}  ${p.id.slice(0, 8)}  ${p.host}:${p.port}  ${dim(ago(p.ts))}`);
  },
  async approve(args) {
    const rw = takeFlag(args, '--rw'), ro = takeFlag(args, '--ro'), minutes = takeFlag(args, '--minutes', true);
    const s = await api('GET', '/api/state');
    const id = args[0]; if (!id) die('usage: ironharness approve <id> [--rw|--ro] [--minutes N]');
    const net = s.pending.find(p => p.id.startsWith(id));
    if (net) { await post('/api/decide', { id: net.id, action: minutes ? 'allow-temp' : 'allow', ...(minutes ? { minutes: Number(minutes) } : {}) }); return console.log(`allowed ${net.host}`); }
    const f = s.requests.find(r => r.id.startsWith(id));
    if (!f) die('no such pending request');
    await post('/api/request', { id: f.id, action: 'allow', mode: rw ? 'rw' : ro ? 'ro' : f.mode, ...(minutes ? { minutes: Number(minutes) } : {}) });
    console.log(`approved ${f.path}`);
  },
  async deny(args) {
    const s = await api('GET', '/api/state');
    const id = args[0]; if (!id) die('usage: ironharness deny <id>');
    const net = s.pending.find(p => p.id.startsWith(id));
    if (net) { await post('/api/decide', { id: net.id, action: 'deny' }); return console.log(`denied ${net.host}`); }
    const f = s.requests.find(r => r.id.startsWith(id)); if (!f) die('no such pending request');
    await post('/api/request', { id: f.id, action: 'deny' });
    console.log(`denied ${f.path}`);
  },

  // ---- network ----
  async allow(args) {
    const minutes = takeFlag(args, '--minutes', true) || takeFlag(args, '--temp', true);
    if (!args[0]) die('usage: ironharness allow <host> [--minutes N]');
    await post('/api/list', minutes ? { list: 'temp', op: 'add', host: args[0], minutes: Number(minutes) } : { list: 'allow', op: 'add', host: args[0] });
    console.log(minutes ? `allowed ${args[0]} for ${minutes} min` : `allowed ${args[0]}`);
  },
  async block(args) {
    if (!args[0]) die('usage: ironharness block <host>');
    await post('/api/list', { list: 'deny', op: 'add', host: args[0] });
    console.log(`blocked ${args[0]}`);
  },
  async net(args) {
    if (!['on', 'off'].includes(args[0])) die('usage: ironharness net on|off');
    await post('/api/network', { enabled: args[0] === 'on' });
    console.log(`network ${args[0]}`);
  },
  async panic() {
    const r = await post('/api/panic', {});
    console.log(`${red('panic:')} network off, all shares off, ${r.stopped} agent(s) stopped. Turn things back on from the control panel.`);
  },

  async mcp(args) {
    const [sub, name, tool] = args;
    if (sub === 'add') {
      const dd = args.indexOf('--');
      const cmd = dd >= 0 ? args.slice(dd + 1) : args.slice(2);
      if (!name || !cmd.length) die('usage: ironharness mcp add <name> -- <command...>');
      const abs = x => (x.startsWith('./') || x.startsWith('../')) ? path.resolve(x) : x;
      await post('/api/mcp/servers', { op: 'add', name, command: abs(cmd[0]), args: cmd.slice(1).map(abs) });
      return console.log(`added ${name} (disabled). Enable it and pick its tools in the control panel, or: ironharness mcp enable ${name}`);
    }
    if (sub === 'rm' || sub === 'remove') { await post('/api/mcp/servers', { op: 'remove', name }); return console.log(`removed ${name}`); }
    if (sub === 'enable' || sub === 'disable') {
      if (!name) die(`usage: ironharness mcp ${sub} <name> [tool]`);
      await post('/api/mcp', { server: name, enabled: sub === 'enable', ...(tool ? { tool } : {}) });
      return console.log(`${sub}d ${tool ? `${name}/${tool}` : name}`);
    }
    die('usage: ironharness mcp add|enable|disable|rm …');
  },

  // ---- model ----
  async model(args) {
    const [sub, provider, id] = args;
    if (!sub || sub === 'status') {
      await ensureDaemon({ quiet: true });
      const s = await api('GET', '/api/state');
      const m = s.model;
      console.log(`provider: ${bold(m.provider)}${m.provider === 'mock' ? yellow('  (fake model: replies are scripted, nothing real is called)') : ''}`);
      if (m.provider !== 'mock') console.log(`model:    ${m.id}\nkey:      ${m.key ? green(m.key) : red('missing; run: ironharness model key ' + m.provider)}`);
      console.log(dim(`\nproviders: ${Object.keys(m.providers).join(', ')}\nswitch: ironharness model use anthropic claude-sonnet-5-5   |   key: ironharness model key anthropic`));
      return;
    }
    if (sub === 'use') {
      if (!provider) die('usage: ironharness model use <provider> [model-id] [--base-url URL]');
      const base = takeFlag(args, '--base-url', true);
      await ensureDaemon({ quiet: true });
      await post('/api/model', { provider, ...(id && !id.startsWith('--') ? { id } : {}), ...(base ? { base_url: base } : {}) });
      const s = await api('GET', '/api/state');
      console.log(`model set to ${s.model.provider}/${s.model.id}`);
      if (!s.model.providers[provider]?.keyless && !s.model.key) console.log(yellow(`no key yet: run \`ironharness model key ${provider}\` (or set ${provider.toUpperCase()}_API_KEY before \`ironharness start\`)`));
      console.log(dim('Takes effect on the next request; no restart needed.'));
      return;
    }
    if (sub === 'key') {
      if (!provider) die('usage: ironharness model key <provider>   (reads the key from a hidden prompt or stdin)');
      await ensureDaemon({ quiet: true });
      const key = await readSecret(`API key for ${provider}: `);
      const r = await post('/api/model/key', { provider, key });
      return console.log(`saved to ${r.source}. The key stays on this machine; the agent never sees it.`);
    }
    if (sub === 'clear') { await post('/api/model/key', { provider, clear: true }); return console.log('key removed'); }
    die('usage: ironharness model [status | use <provider> [id] | key <provider> | clear <provider>]');
  },

  async logs(args) {
    const follow = takeFlag(args, '-f'); const n = Number(takeFlag(args, '-n', true)) || 40;
    const fmt = e => {
      const t = new Date(e.ts).toLocaleTimeString();
      const { ts, type, ...rest } = e;
      const kind = e.kind === 'net' ? 'net' : type;
      delete rest.kind;
      return `${dim(t)} ${bold(String(kind).padEnd(6))} ${Object.entries(rest).map(([k, v]) => `${k}=${typeof v === 'object' ? JSON.stringify(v) : v}`).join(' ')}`;
    };
    let lines = []; try { lines = fs.readFileSync(paths.log, 'utf8').trimEnd().split('\n').slice(-n); } catch {}
    for (const l of lines) { try { console.log(fmt(JSON.parse(l))); } catch {} }
    if (!follow) return;
    let size = fs.existsSync(paths.log) ? fs.statSync(paths.log).size : 0;
    for (;;) {
      await sleep(500);
      const st = fs.existsSync(paths.log) ? fs.statSync(paths.log).size : 0;
      if (st > size) {
        const fd = fs.openSync(paths.log, 'r'); const buf = Buffer.alloc(st - size); fs.readSync(fd, buf, 0, buf.length, size); fs.closeSync(fd);
        for (const l of buf.toString().split('\n').filter(Boolean)) { try { console.log(fmt(JSON.parse(l))); } catch {} }
      }
      size = st;
    }
  },
};

async function findGrant(nameOrId) {
  if (!nameOrId) die('which share? (see `ironharness files`)');
  const s = await api('GET', '/api/state');
  const g = s.grants.find(x => x.name === nameOrId || x.id === nameOrId || x.host_path === path.resolve(cleanPath(nameOrId)));
  if (!g) die(`no share called "${nameOrId}" (see \`ironharness files\`)`);
  return g;
}

function readSecret(prompt) {
  return new Promise(resolve => {
    if (!process.stdin.isTTY) { let b = ''; process.stdin.on('data', d => b += d).on('end', () => resolve(b.trim())); return; }
    process.stderr.write(prompt);
    process.stdin.setRawMode(true); process.stdin.resume(); process.stdin.setEncoding('utf8');
    let s = '';
    const onData = ch => {
      for (const k of ch) {
        if (k === '\r' || k === '\n') { process.stdin.setRawMode(false); process.stdin.pause(); process.stdin.off('data', onData); process.stderr.write('\n'); return resolve(s.trim()); }
        if (k === '\u0003') { process.stderr.write('\n'); process.exit(130); }
        if (k === '\u007f') s = s.slice(0, -1); else s += k;
      }
    };
    process.stdin.on('data', onData);
  });
}

const [cmd, ...rest] = process.argv.slice(2);
if (!cmd || cmd === '-h' || cmd === '--help' || cmd === 'help') { console.log(USAGE); process.exit(0); }
if (!commands[cmd]) die(`unknown command "${cmd}". Try \`ironharness help\`.`, 2);
commands[cmd](rest).then(code => process.exit(typeof code === 'number' ? code : 0), e => die(e.message));
