#!/usr/bin/env node
// `ih` is pi, sandboxed. Run it in a project folder; every pi flag works.
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { homePaths } from '../src/home.js';
import { checkShare, within } from '../src/paths.js';
import { unsafeProjectFiles } from '../src/guard.js';
import * as box from '../src/sandbox.js';

const HELP = `ih — pi, with its tools in a sandbox you control.

  ih                 start in this folder (the agent can read and change it, nothing else)
  ih <folder>        start in that folder
  ih -c | -r         continue the last session | pick an earlier one (any pi flag works)
  ih -p "question"   one-off, non-interactive (anything that would need asking is refused)

  ih doctor          check Docker, pi and voice
  ih build           rebuild the sandbox image (--pull for fresh packages)
  ih voice-setup     download the local speech model for dictation

Inside:  ctrl+n dictate · /sandbox network and sharing · /add-dir <path> [rw]`;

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
  try {
    const [top, common] = execFileSync('git', ['-C', project, 'rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir'], { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim().split('\n');
    if (fs.realpathSync(top) !== project) return fs.realpathSync(top);
    const dir = fs.realpathSync(common);
    return within(dir, project) ? null : dir;
  } catch { return null; }
}

async function needDocker() {
  const a = await box.available();
  if (!a.ok) die(a.reason);
}

async function run(args) {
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
  const factory = createExtension({ piSdk, tui, paths, project, repo, env: gitIdentity() });
  setupCli();
  // Only IronHarness's sandboxed tools exist: no other extensions (MCP, codemode, …), no project
  // .pi config, no skills (their files live outside the sandbox).
  await piSdk.main(['--no-extensions', '--no-approve', '--no-skills', '--tools', TOOLS.join(','), ...args],
    { extensionFactories: [{ name: 'ironharness', hidden: true, factory }] });
}

const commands = {
  async help() { console.log(HELP); },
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
    row(!why, `dictation (${policy.get().voice.key})`, why);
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
