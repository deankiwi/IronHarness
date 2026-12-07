#!/usr/bin/env node
// `ih` is pi, sandboxed. Run it in a project folder; every pi flag works.
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { homePaths } from '../src/home.js';
import { checkShare, within } from '../src/paths.js';
import { NET_MODES } from '../src/proxy.js';
import { unsafeProjectFiles } from '../src/guard.js';
import * as box from '../src/sandbox.js';

const HELP = `ih — pi, with its tools in a sandbox you control.

  ih                 start in this folder (the agent can read and change it, nothing else)
  ih <folder>        start in that folder
  ih -c | -r         continue the last session | pick an earlier one (any pi flag works)
  ih -p "question"   one-off, non-interactive (anything that would need asking is refused)

Network, for this agent only:
  --net off|locked|ask|open    internet: none | only --allow sites | ask about new ones (default) | anything
  --mac off|ask|all|5432,3000  services on this Mac (default: ask about each port)
  --allow github.com,pypi.org  sites this agent may use without asking

Saved for every agent (running ones pick changes up):
  ih sites                     show them
  ih allow|block|remove <site or mac:PORT>

  ih doctor          check Docker, pi and voice
  ih build           rebuild the sandbox image (--pull for fresh packages)
  ih voice-setup     download the local speech model for dictation

Inside:  hold space to dictate · /sandbox this agent's network and sharing · /add-dir <path> [rw]`;

const die = msg => { console.error(`ih: ${msg}`); process.exit(1); };
const MODEL_URL = 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/';

/** The installed pi package (the one your `pi` command runs). */
function findPi() {
  const onPath = (process.env.PATH || '').split(path.delimiter).map(d => path.join(d, 'pi'));
  for (const bin of [process.env.IRONHARNESS_PI, ...onPath].filter(Boolean)) {
    let dir;
    try { dir = path.dirname(fs.realpathSync(bin)); } catch { continue; }
    for (; dir !== path.dirname(dir); dir = path.dirname(dir)) {
      try { if (JSON.parse(fs.readFileSync(path.join(dir, 'package.json'))).name === '@earendil-works/pi-coding-agent') return dir; } catch {}
    }
  }
  return die('pi is not installed. Install it with: npm install -g @earendil-works/pi-coding-agent');
}

async function loadPi() {
  const root = findPi();
  const load = f => import(pathToFileURL(f).href);
  const piSdk = await load(path.join(root, 'dist/index.js'));
  const { setupCli } = await load(path.join(root, 'dist/cli/setup.js'));
  const require = createRequire(path.join(root, 'package.json'));
  const tuiDir = require.resolve.paths('@earendil-works/pi-tui')
    .map(d => path.join(d, '@earendil-works/pi-tui')).find(d => fs.existsSync(d));
  const tui = await load(path.join(tuiDir, 'dist/index.js'));
  return { root, piSdk, setupCli, tui };
}

function gitIdentity() {
  const get = k => { try { return execFileSync('git', ['config', '--get', k]).toString().trim(); } catch { return ''; } };
  const name = get('user.name'), email = get('user.email');
  return name && email ? { GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_NAME: name, GIT_COMMITTER_EMAIL: email } : {};
}

/** The part of the enclosing git repository that lies outside `project`, if any. */
function outerRepo(project) {
  // Found by looking, not by asking git: a repository's config (which the agent may have written in
  // an earlier session) can claim any folder as its work tree.
  let top = project;
  while (!fs.existsSync(path.join(top, '.git'))) {
    if (top === path.dirname(top)) return null;
    top = path.dirname(top);
  }
  if (top !== project) return top;
  try {
    const common = execFileSync('git', ['-C', project, 'rev-parse', '--path-format=absolute', '--git-common-dir'], { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
    const dir = fs.realpathSync(common);
    return within(dir, project) ? null : dir;
  } catch { return null; }
}

async function needDocker() {
  const a = await box.available();
  if (!a.ok) die(a.reason);
}

/** Take IronHarness's own flags out of what goes to pi. */
function networkFlags(args) {
  const take = name => {
    const values = [];
    for (let i = 0; i < args.length;) {
      if (args[i] === name) { if (args[i + 1] === undefined) die(`${name} needs a value`); values.push(args[i + 1]); args.splice(i, 2); }
      else if (args[i].startsWith(name + '=')) { values.push(args[i].slice(name.length + 1)); args.splice(i, 1); }
      else i++;
    }
    return values;
  };
  const net = take('--net').pop(), mac = take('--mac').pop();
  const allow = take('--allow').flatMap(v => v.split(',')).filter(Boolean);
  const out = { allow };
  if (net !== undefined) { if (!NET_MODES.includes(net)) die(`--net must be one of: ${NET_MODES.join(', ')}`); out.mode = net; }
  if (mac !== undefined) {
    if (/^\d+(,\d+)*$/.test(mac)) { out.ports = mac.split(',').map(Number); if (net === 'locked') out.mac = 'listed'; }
    else if (['off', 'ask', 'all'].includes(mac)) out.mac = mac;
    else die('--mac must be off, ask, all or a list of ports like 5432,3000');
  }
  return out;
}

async function run(args) {
  const network = networkFlags(args);
  if (args[0] && !args[0].startsWith('-') && fs.existsSync(args[0]) && fs.statSync(args[0]).isDirectory()) process.chdir(args.shift());
  const paths = homePaths();
  let project;
  try { project = checkShare(process.cwd(), { ironHome: paths.home }).path; }
  catch (e) { die(`${e.message}.\n    cd into a project folder and run ih there.`); }
  const repo = outerRepo(project);
  const unsafe = unsafeProjectFiles(project, repo);
  if (unsafe) die(unsafe);
  await needDocker();
  if (!await box.imageReady()) {
    console.error('First run: building the sandbox image (about a minute, once)…');
    await box.buildImage();
  }
  const { piSdk, setupCli, tui } = await loadPi();
  const { createExtension, TOOLS } = await import('../src/extension.js');
  const factory = createExtension({ piSdk, tui, paths, project, repo, network, env: gitIdentity() });
  setupCli();
  // Only IronHarness's sandboxed tools exist: no other extensions (MCP, codemode, …), no project
  // .pi config, no skills (their files live outside the sandbox).
  await piSdk.main(['--no-extensions', '--no-approve', '--no-skills', '--tools', TOOLS.join(','), ...args],
    { extensionFactories: [{ name: 'ironharness', hidden: true, factory }] });
}

async function editSaved(list, [target]) {
  if (!target) die(`usage: ih ${list || 'remove'} <site or mac:PORT>`);
  const { createPolicy } = await import('../src/policy.js');
  const { saveRule } = await import('../src/proxy.js');
  saveRule(createPolicy(homePaths()), target, list);
  console.log(`${target}: ${list ? `${list}ed` : 'removed'} (saved for every agent)`);
}

const commands = {
  async help() { console.log(HELP); },
  async allow(args) { await editSaved('allow', args); },
  async block(args) { await editSaved('block', args); },
  async remove(args) { await editSaved(null, args); },
  async sites() {
    const { createPolicy, DEFAULT_DENY } = await import('../src/policy.js');
    const n = createPolicy(homePaths()).get().network;
    console.log(`new agents:  internet ${n.mode}, your Mac ${n.mac}`);
    console.log(`allowed:     ${[...n.allow, ...n.mac_ports.map(p => `mac:${p}`)].join(', ') || '(nothing yet)'}`);
    console.log(`blocked:     ${n.deny.filter(h => !DEFAULT_DENY.includes(h)).join(', ') || '(none of your own)'}  + ${n.deny.filter(h => DEFAULT_DENY.includes(h)).length} paste and file-drop sites`);
  },
  async build(args) {
    await needDocker();
    await box.buildImage({ args: args.includes('--pull') ? ['--pull', '--no-cache'] : [] });
  },
  async doctor() {
    const paths = homePaths();
    let bad = 0;
    const row = (ok, label, hint) => { console.log(`${ok ? '✓' : '✗'} ${label}${!ok && hint ? `  — ${hint}` : ''}`); if (!ok) bad++; };
    const a = await box.available();
    row(a.ok, 'Docker is running', a.reason);
    if (a.ok) row(await box.imageReady(), 'sandbox image built', 'built on first `ih`, or: ih build');
    const { root } = await loadPi();
    row(true, `pi ${JSON.parse(fs.readFileSync(path.join(root, 'package.json'))).version}`);
    const { createPolicy } = await import('../src/policy.js');
    const { createVoice } = await import('../src/voice.js');
    const policy = createPolicy(paths);
    const why = createVoice({ config: () => policy.get().voice, modelsDir: paths.models }).problem();
    row(!why, 'dictation (hold space)', why);
    process.exitCode = bad ? 1 : 0;
  },
  async 'voice-setup'() {
    const paths = homePaths();
    const { createPolicy } = await import('../src/policy.js');
    const { model: set } = createPolicy(paths).get().voice;
    const model = /^ggml-[\w.-]+\.bin$/.test(set) ? set : 'ggml-small.en.bin';
    const dest = path.join(paths.models, model);
    if (!fs.existsSync(dest)) {
      console.log(`Downloading ${model} to ${dest}…`);
      const r = spawnSync('curl', ['-fL', '--progress-bar', '-o', `${dest}.part`, MODEL_URL + encodeURIComponent(model)], { stdio: 'inherit' });
      if (r.status) die('download failed');
      fs.renameSync(`${dest}.part`, dest);
    }
    console.log('Speech model ready. You also need: brew install ffmpeg whisper-cpp');
  },
};

const args = process.argv.slice(2);
if (['-h', '--help'].includes(args[0])) args[0] = 'help';
if (args[0] === 'run') args.shift(); // the old spelling
try {
  if (Object.hasOwn(commands, args[0])) await commands[args[0]](args.slice(1));
  else await run(args);
} catch (e) { die(e.message); }
