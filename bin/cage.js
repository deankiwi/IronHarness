#!/usr/bin/env node
// pi-cage CLI. Policy changes go through the daemon's Bearer-token API so the daemon
// stays the single writer of policy.json.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { cagePaths, createStore } from '../src/core/store.js';
import { runningPid, readInfo } from '../src/host.js';

const HOST_JS = fileURLToPath(new URL('../src/host.js', import.meta.url));
const paths = cagePaths();

const USAGE = `usage: cage <command>
  up [--lan] [-d] [--port N]   start the daemon (foreground; -d detaches, logs to run/host.log)
  down | status | ui           stop / show state / print the UI URL and token
  run [--] [pi args]           run pi in the sandbox (e.g. cage run -- -c)
  allow <host> [--temp MIN]    allow a host (always, or for MIN minutes)
  deny <host>                  deny a host
  net on|off                   network kill switch
  mount <path> [--name n] [--ro|--rw]   share a host dir at /mnt/<name> (existing name: change mode)
  unmount <name>               remove a share
  mcp add <name> -- <cmd...>   add a stdio MCP server (starts disabled)
  mcp enable|disable <name> [tool]`;

const die = (msg, code = 1) => { console.error(`cage: ${msg}`); process.exit(code); };

function takeFlag(args, name, hasValue = false) {
  const i = args.indexOf(name);
  if (i < 0) return hasValue ? undefined : false;
  const [, v] = args.splice(i, hasValue ? 2 : 1);
  if (hasValue && v === undefined) die(`${name} needs a value`);
  return hasValue ? v : true;
}

function daemon() {
  const pid = runningPid(paths);
  const info = readInfo(paths);
  if (!pid || !info || info.pid !== pid) die('daemon is not running (start it with `cage up -d`)');
  return info;
}

function token() { return fs.readFileSync(paths.token, 'utf8').trim(); }

function api(method, p, body) {
  const info = daemon();
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const req = http.request({ host: '127.0.0.1', port: info.port, path: p, method,
      headers: { authorization: `Bearer ${token()}`, ...(data ? { 'content-type': 'application/json' } : {}) } }, res => {
      let b = ''; res.on('data', c => b += c);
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

async function waitFor(fn, ms = 10000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { const v = fn(); if (v) return v; await new Promise(r => setTimeout(r, 100)); }
  return null;
}

function printUrls(info) {
  console.log(`UI:    ${info.url}`);
  for (const u of info.lanUrls || []) console.log(`LAN:   ${u}`);
  console.log(`token: ${token()}`);
}

const commands = {
  async up(args) {
    const detach = takeFlag(args, '-d') || takeFlag(args, '--detach');
    const lan = takeFlag(args, '--lan');
    const port = takeFlag(args, '--port', true);
    const pid = runningPid(paths);
    if (pid) die(`already running (pid ${pid})`);
    const hostArgs = [...(lan ? ['--lan'] : []), ...(port ? ['--port', port] : [])];
    if (!detach) {
      const { main } = await import('../src/host.js');
      await main({ lan, port: port ? Number(port) : undefined });
      return 'keep';
    }
    createStore(paths); // ensure dirs
    const out = fs.openSync(paths.hostLog, 'a', 0o600);
    const child = spawn(process.execPath, [HOST_JS, ...hostArgs], { detached: true, stdio: ['ignore', out, out] });
    child.unref();
    fs.closeSync(out);
    const info = await waitFor(() => { const i = readInfo(paths); return i?.pid === child.pid && runningPid(paths) === child.pid && i; });
    if (!info) die(`daemon did not start; see ${paths.hostLog}`);
    console.log(`pi-cage up (pid ${info.pid}), log ${paths.hostLog}`);
    printUrls(info);
  },

  async down() {
    const pid = runningPid(paths);
    if (!pid) return console.log('not running');
    process.kill(pid, 'SIGTERM');
    const gone = await waitFor(() => !runningPid(paths), 8000);
    if (!gone) { process.kill(pid, 'SIGKILL'); await waitFor(() => !runningPid(paths), 2000); }
    console.log(`stopped (pid ${pid})`);
  },

  async status() {
    const pid = runningPid(paths);
    if (!pid) { console.log(`not running (home ${paths.home})`); return 3; }
    const info = readInfo(paths);
    const s = await api('GET', '/api/state');
    const n = s.policy.network;
    console.log(`running (pid ${pid}), home ${paths.home}`);
    console.log(`UI: ${info.url.replace(/\?token=.*/, '')}${info.lan ? ' (+LAN)' : ''}`);
    console.log(`network: ${n.enabled ? 'on' : 'OFF'}; allow: ${n.allow.join(', ') || '-'}; deny: ${n.deny.join(', ') || '-'}` +
      (n.temp.length ? `; temp: ${n.temp.map(t => t.host).join(', ')}` : ''));
    if (s.pending.length) console.log(`pending: ${s.pending.map(p => `${p.host}:${p.port}`).join(', ')}`);
    for (const m of s.policy.mounts) console.log(`mount: /mnt/${m.name} -> ${m.host_path} (${m.mode})`);
    for (const [name, sv] of Object.entries(s.policy.mcp.servers)) {
      const on = Object.entries(sv.tools || {}).filter(([, v]) => v).map(([t]) => t);
      console.log(`mcp: ${name} ${sv.enabled ? 'enabled' : 'disabled'}; tools on: ${on.join(', ') || '-'}`);
    }
  },

  async ui() { printUrls(daemon()); },

  async run(args) {
    if (args[0] === '--') args = args.slice(1);
    daemon();
    if (!fs.existsSync(paths.proxySock)) die('daemon is up but the proxy socket is missing');
    const { install, isInstalled } = await import('../src/pi/install.js');
    const { writeConfig, PI_ARGS } = await import('../src/pi/config.js');
    const { launch, tiocstiBlocked } = await import('../src/sandbox/launch.js');
    if (!isInstalled()) { console.error('cage: installing pi into vendor/ …'); install({ quiet: false }); }
    // Regenerated at every launch: anything the agent changed in its config dir last time is reset.
    writeConfig(paths);
    const interactive = !!process.stdin.isTTY;
    let newSession = true;
    if (interactive) {
      if (tiocstiBlocked()) newSession = false;
      else console.error('cage: warning: TIOCSTI cannot be blocked here, keeping --new-session; the TUI may not resize or handle Ctrl-C well.');
    }
    const store = createStore(paths);
    const sb = launch({ store, paths, piArgs: [...PI_ARGS, ...args], stdio: 'inherit', newSession });
    // The terminal's Ctrl-C reaches pi directly; don't let it kill us first.
    process.on('SIGINT', () => {});
    process.on('SIGTERM', () => sb.kill('SIGTERM'));
    process.on('SIGHUP', () => sb.kill('SIGHUP'));
    sb.ready.catch(e => console.error(`cage: ${e.message}`));
    const { code, signal } = await sb.exited;
    return signal ? 128 + (os.constants.signals[signal] || 1) : code ?? 1;
  },

  async allow(args) {
    const temp = takeFlag(args, '--temp', true);
    const host = args[0] || die('usage: cage allow <host> [--temp MIN]');
    await post('/api/list', temp ? { list: 'temp', op: 'add', host, minutes: Number(temp) } : { list: 'allow', op: 'add', host });
    console.log(temp ? `allowed ${host} for ${temp} min` : `allowed ${host}`);
  },
  async deny(args) {
    const host = args[0] || die('usage: cage deny <host>');
    await post('/api/list', { list: 'deny', op: 'add', host });
    console.log(`denied ${host}`);
  },
  async net(args) {
    if (!['on', 'off'].includes(args[0])) die('usage: cage net on|off');
    await post('/api/network', { enabled: args[0] === 'on' });
    console.log(`network ${args[0]}`);
  },
  async mount(args) {
    const name = takeFlag(args, '--name', true);
    const mode = takeFlag(args, '--rw') ? 'rw' : takeFlag(args, '--ro') ? 'ro' : takeFlag(args, '--off') ? 'off' : undefined;
    const p = args[0];
    const s = await api('GET', '/api/state');
    // Existing share (by name, or by its host path): change its mode live.
    const existing = s.policy.mounts.find(m => (name ? m.name === name : m.name === p) ||
                                               (p && !name && fs.existsSync(p) && fs.realpathSync(p) === m.host_path));
    if (existing && (!p || !name || fs.existsSync(p) && fs.realpathSync(p) === existing.host_path)) {
      await post('/api/mounts', { op: 'mode', name: existing.name, mode: mode || 'ro' });
      return console.log(`/mnt/${existing.name} is now ${mode || 'ro'}`);
    }
    if (!p) die('usage: cage mount <path> [--name n] [--ro|--rw]');
    const r = await post('/api/mounts', { op: 'add', host_path: path.resolve(p), mode: mode || 'ro', ...(name ? { name } : {}) });
    console.log(`mounted ${path.resolve(p)} at /mnt/${r.name} (${mode || 'ro'})`);
  },
  async unmount(args) {
    const name = args[0] || die('usage: cage unmount <name>');
    await post('/api/mounts', { op: 'remove', name });
    console.log(`removed /mnt/${name}`);
  },
  async mcp(args) {
    const [sub, name, tool] = args;
    if (sub === 'add') {
      const dd = args.indexOf('--');
      const cmd = dd >= 0 ? args.slice(dd + 1) : args.slice(2);
      if (!name || !cmd.length) die('usage: cage mcp add <name> -- <command...>');
      // Resolve relative paths now: the daemon's cwd is not ours.
      const abs = a => (a.startsWith('./') || a.startsWith('../')) ? path.resolve(a) : a;
      await post('/api/mcp/servers', { op: 'add', name, command: abs(cmd[0]), args: cmd.slice(1).map(abs) });
      return console.log(`added MCP server ${name} (disabled; \`cage mcp enable ${name}\`, then enable its tools)`);
    }
    if (sub === 'rm' || sub === 'remove') { await post('/api/mcp/servers', { op: 'remove', name }); return console.log(`removed ${name}`); }
    if (sub === 'enable' || sub === 'disable') {
      if (!name) die(`usage: cage mcp ${sub} <name> [tool]`);
      await post('/api/mcp', { server: name, enabled: sub === 'enable', ...(tool ? { tool } : {}) });
      return console.log(`${sub}d ${tool ? `${name}/${tool}` : name}`);
    }
    die('usage: cage mcp add|enable|disable|rm …');
  },
};

const [cmd, ...rest] = process.argv.slice(2);
if (!cmd || cmd === '-h' || cmd === '--help' || cmd === 'help') { console.log(USAGE); process.exit(0); }
if (!commands[cmd]) die(`unknown command ${cmd}\n${USAGE}`, 2);
commands[cmd](rest).then(code => { if (code !== 'keep') process.exit(typeof code === 'number' ? code : 0); },
  e => die(e.message));
