#!/usr/bin/env node
// `ih` is pi, sandboxed. Run it in a project folder; every pi flag works.
import { execFileSync, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import readline from 'node:readline';
import { pathToFileURL } from 'node:url';
import { homePaths } from '../src/home.js';
import { checkShare, within } from '../src/paths.js';
import { NET_MODES } from '../src/proxy.js';
import { unsafeProjectFiles } from '../src/guard.js';
import * as box from '../src/sandbox.js';
import { findPi, piVersion, checkVersion, piToInstall, nodeProblem, unsafeFlag, chosenExtensions, SANDBOXED_TOOLS } from '../src/pi.js';
import { createPolicy } from '../src/policy.js';
import { ROOT, ownVersion, updateSelf } from '../src/selfupdate.js';

const HELP = `ih — pi, with its tools in a sandbox you control.

  ih                 start in this folder (the agent can read and change it, nothing else)
  ih <folder>        start in that folder
  ih -c | -r         continue the last session | pick an earlier one (most pi flags work)
  ih -p "question"   one-off, non-interactive (anything that would need asking is refused)

Network, for this agent only:
  --net off|locked|ask|open    internet: none | only --allow sites | ask about new ones (default) | anything
  --mac off|ask|all|5432,3000  services on this Mac (default: ask about each port)
  --allow github.com,pypi.org  sites this agent may use without asking
  --docker on|<minutes>        read-only Docker access without asking (otherwise the agent asks)
  --kube all|<context,…>       read-only Kubernetes access to those contexts, no Secrets

Saved for every agent (running ones pick changes up):
  ih sites                     show them
  ih allow|block|remove <site or mac:PORT>

MCP servers (they run on this Mac; the agent gets their tools, and asks first if you like):
  ih mcp                       list them
  ih mcp install <folder|url>  review and install one (inside ih: /mcp install)
  ih mcp update|remove <name>  ih mcp ask|tell|allow <name>  ih mcp secret <name> <VARIABLE>

  ih auth login      sign in (pi's own sign-in)
  ih doctor          check Node, pi, Docker, settings and voice
  ih update          get the newest IronHarness, and what it needs
  ih updates         only look: newer IronHarness, pi, or tools the agent installed?
  ih build           rebuild the sandbox image (--pull for fresh packages)
  ih voice-setup     download the local speech model for dictation
  ih completion      tab completion for your shell: ih completion install

Inside:  hold space to dictate · /sandbox this agent's network and sharing · /mcp servers · /add-dir <path> [rw]
         Tab completes their options.`;

const die = msg => { console.error(`ih: ${msg}`); process.exit(1); };
// whisper.cpp's speech models (OpenAI's Whisper, converted by the whisper.cpp project), pinned to one
// revision and checked against the SHA-256 that Hugging Face lists for it.
const MODEL_URL = 'https://huggingface.co/ggerganov/whisper.cpp/resolve/5359861c739e955e79d9a303bcbc70fb988958b1/';
const MODEL_SHA256 = {
  'ggml-tiny.en.bin': '921e4cf8686fdd993dcd081a5da5b6c365bfde1162e72b08d75ac75289920b1f',
  'ggml-base.en.bin': 'a03779c86df3323075f5e796cb2ce5029f00ec8869eee3fdfb897afe36c6d002',
  'ggml-small.en.bin': 'c6138d6d58ecc8322097e0f987c32f1be8bb0a18532a3f88f734d1bbf9c41e5d',
  'ggml-small.bin': '1be3a9b2063867b937e64e2ec7483364a79917e157fa98c5d94b5c1fffea987b',
  'ggml-medium.en.bin': 'cc37e93478338ec7700281a7ac30a10128929eb8f427dda2e865faa8f6da4356',
  'ggml-medium.bin': '6c14d5adee5f86394037b4e4e8b59f1673b6cee10e3cf0b11bbdbee79c156208',
  'ggml-large-v3-turbo.bin': '1fc70f774d38eb169993ac391eea357ef47c88757ef72ee5943879b7e8e2bc69',
  'ggml-large-v3.bin': '64d182b440b98d5203c4f9bd541544d84c605196c4f7b845dfa11fb23594d1e2',
};

async function loadPi() {
  const old = nodeProblem();
  if (old) die(old);
  const root = findPi();
  if (!root) die('pi is not installed. Install it with: npm install -g @earendil-works/pi-coding-agent');
  const { error, warning } = checkVersion(piVersion(root));
  if (error) die(error);
  if (warning) console.error(`ih: ${warning}`);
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
  const docker = take('--docker').pop(), kube = take('--kube').pop();
  const out = { allow };
  if (docker !== undefined) {
    if (docker !== 'on' && !/^\d+$/.test(docker)) die('--docker must be on (until you quit) or a number of minutes');
    out.docker = docker === 'on' ? 0 : Number(docker);
  }
  if (kube !== undefined) out.kube = kube === 'all' ? [] : kube.split(',').filter(Boolean);
  if (net !== undefined) { if (!NET_MODES.includes(net)) die(`--net must be one of: ${NET_MODES.join(', ')}`); out.mode = net; }
  if (mac !== undefined) {
    if (/^\d+(,\d+)*$/.test(mac)) { out.ports = mac.split(',').map(Number); if (net === 'locked') out.mac = 'listed'; }
    else if (['off', 'ask', 'all'].includes(mac)) out.mac = mac;
    else die('--mac must be off, ask, all or a list of ports like 5432,3000');
  }
  return out;
}

async function run(args) {
  // Signing in is pi's own business and needs no sandbox.
  // (A folder of that name still opens as a folder.)
  const isFolder = a => !!a && fs.existsSync(a) && fs.statSync(a).isDirectory();
  if (args[0] === 'auth' && (args.length > 1 || !isFolder('auth'))) {
    const { piSdk, setupCli } = await loadPi();
    setupCli();
    return piSdk.main(args);
  }
  // Anything else after our flags would be sent to the model as a question.
  if (['install', 'uninstall', 'list', 'config'].includes(args[0]) && !isFolder(args[0])) die(`that is a pi command: run \`pi ${args.join(' ')}\` instead. (Plugins are off inside ih; see "Plugins" in the README.)`);
  const network = networkFlags(args);
  const unsafeArg = unsafeFlag(args);
  if (unsafeArg) die(unsafeArg);
  if (args[0] && !args[0].startsWith('-') && fs.existsSync(args[0]) && fs.statSync(args[0]).isDirectory()) process.chdir(args.shift());
  const paths = homePaths();
  const policy = createPolicy(paths);
  // Starting on defaults could be looser than what you wrote, so say so instead.
  const broken = policy.problem();
  if (broken) die(broken);
  const extensions = chosenExtensions(policy.get().extensions);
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
  const { createExtension } = await import('../src/extension.js');
  const factory = createExtension({ piSdk, tui, paths, project, repo, network, env: gitIdentity(), args, extensions });
  setupCli();
  // Only IronHarness's sandboxed tools exist: no other extensions (pi's own MCP, codemode, …) unless
  // you listed them, no project .pi config, no skills (their files live outside the sandbox).
  // mcp__* lets pi declare the tools of MCP servers you installed with /mcp; IronHarness registers
  // those itself, and refuses any other tool call (see tool_call in extension.js).
  await piSdk.main(['--no-extensions', '--no-approve', '--no-skills', '--tools', [...SANDBOXED_TOOLS, 'mcp__*'].join(','), ...extensions.flatMap(e => ['-e', e]), ...args],
    { extensionFactories: [{ name: 'ironharness', hidden: true, factory }] });
}

async function editSaved(list, [target]) {
  if (!target) die(`usage: ih ${list || 'remove'} <site or mac:PORT>`);
  if (/^(npm|git):/.test(target)) die(`that is a pi command: run \`pi remove ${target}\` instead.`);
  const { saveRule } = await import('../src/proxy.js');
  saveRule(createPolicy(homePaths()), target, list);
  console.log(`${target}: ${list ? `${list}ed` : 'removed'} (saved for every agent)`);
}

// ---------- asking in the terminal (for `ih mcp …`) ----------

function terminalUi() {
  // One reader for every question, so answers piped in all arrive.
  let rl = null, muted = false;
  const reader = () => {
    if (rl) return rl;
    rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: !!process.stdin.isTTY });
    const write = rl._writeToOutput?.bind(rl);
    // Hidden typing for secrets: show a dot per key instead.
    if (write) rl._writeToOutput = s => muted && !/^\r?\n$/.test(s) ? process.stdout.write(s.includes(':') ? s : '•'.repeat([...s].length)) : write(s);
    const lines = [];
    let waiter = null;
    rl.on('line', l => waiter ? (waiter(l), waiter = null) : lines.push(l));
    rl.on('close', () => { waiter?.(undefined); waiter = null; rl.closed = true; });
    rl.next = q => { process.stdout.write(q); return lines.length ? Promise.resolve(lines.shift()) : rl.closed ? Promise.resolve(undefined) : new Promise(r => { waiter = r; }); };
    return rl;
  };
  const question = q => reader().next(q);
  return {
    close: () => rl?.close(),
    async select(title, options) {
      console.log(`\n${title}`);
      options.forEach((o, i) => console.log(`  ${i + 1}. ${o}`));
      for (;;) {
        const a = await question(`Choose 1-${options.length} [1]: `);
        if (a === undefined) return undefined;
        const n = Number(a.trim() || 1);
        if (options[n - 1]) return options[n - 1];
      }
    },
    async input(title) { return question(`${title}: `); },
    async secret(title) {
      process.stdout.write(`${title}: `);
      muted = true;
      try { return await question(''); } finally { muted = false; if (process.stdin.isTTY) process.stdout.write('\n'); }
    },
    async show(title, text) {
      if (process.stdout.isTTY) spawnSync('less', ['-R', '-P', `${title.replace(/[?:.%\\]/g, '')} (q to close)`], { input: text, stdio: ['pipe', 'inherit', 'inherit'] });
      else console.log(`${title}\n${text}`);
    },
    notify(text, level) { console.log(`${level === 'error' ? 'ih: ' : ''}${text}`); },
  };
}

// ---------- tab completion for your shell ----------

async function shellSpec() {
  const { word, DIRS } = await import('../src/complete.js');
  const { MODES, MODE_HELP, summaryOf } = await import('../src/mcp.js');
  const { DEFAULT_DENY } = await import('../src/policy.js');
  const policy = () => createPolicy(homePaths()).get();
  const servers = (next = null) => () => Object.fromEntries(Object.entries(policy().mcp).map(([n, c]) => [n, word(summaryOf(n, c), next)]));
  const contexts = () => {
    try { return execFileSync('kubectl', ['config', 'get-contexts', '-o', 'name'], { stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000 }).toString().split('\n').filter(Boolean); }
    catch { return []; }
  };
  const list = (names, help, next = null) => Object.fromEntries(names.map(n => [n, word(help, next)]));
  const top = () => ({ ...flags(), [DIRS]: word('') });
  const flags = () => ({
    '--net': word('internet for this agent', { off: word('no internet', top), locked: word('only --allow sites, never asks', top), ask: word('asks about new sites (default)', top), open: word('any website', top) }),
    '--mac': word('services on this Mac', { off: word('none', top), ask: word('asks for each port (default)', top), all: word('every port', top), '*': word('ports, e.g. 5432,3000', top) }),
    '--allow': word('sites this agent may use without asking', { '*': word('', top) }),
    '--docker': word('read-only Docker, without asking', { on: word('until you quit', top), 30: word('minutes', top), 120: word('minutes', top) }),
    '--kube': word('read-only Kubernetes, without asking', () => ({ all: word('every context', top), ...list(contexts(), 'context', top) })),
    '-c': word('continue the last session', top), '-r': word('pick an earlier session', top), '-p': word('one-off question, then exit', { '*': word('', top) }),
    '--model': word('model to use', { '*': word('', top) }), '--provider': word('provider to use', { '*': word('', top) }),
    '--thinking': word('thinking level', list(['off', 'minimal', 'low', 'medium', 'high', 'xhigh'], 'level', top)),
  });
  const mcpNames = servers();
  return () => ({
    sites: word('show saved sites'),
    allow: word('allow a site for every agent', { '*': word('') }), block: word('block a site for every agent', { '*': word('') }),
    remove: word('forget a saved site', () => { const n = policy().network; return list([...n.allow, ...n.deny.filter(h => !DEFAULT_DENY.includes(h)), ...n.mac_ports.map(p => `mac:${p}`)], 'saved'); }),
    mcp: word('MCP servers', {
      list: word('list them'), install: word('review and install a server from a folder, or a hosted one by URL', { [DIRS]: word('') }),
      update: word('review changes and install them', mcpNames), remove: word('remove a server and its secrets', mcpNames),
      ...Object.fromEntries(MODES.map(m => [m, word(MODE_HELP[m], mcpNames)])),
      sensitive: word('after it, new outside sites ask first', servers({ on: word('sensitive'), off: word('not sensitive') })),
      secret: word('store a token in the Keychain', servers({ '*': word('environment variable') })),
    }),
    auth: word('sign in (pi)', { login: word('sign in to a provider') }),
    doctor: word('check Node, pi, Docker, settings'), update: word('get the newest IronHarness'), updates: word('only look: newer IronHarness, pi or tools?'),
    build: word('rebuild the sandbox image', { '--pull': word('with fresh packages') }), 'voice-setup': word('download the speech model'),
    completion: word('tab completion for your shell', { install: word('add it to your shell (zsh or bash)'), zsh: word('print the zsh script'), bash: word('print the bash script') }),
    help: word('show help'),
    ...top(),
  });
}

/** Add tab completion to your shell's startup file, once. */
function installCompletion() {
  const shell = path.basename(process.env.SHELL || 'zsh');
  if (!['zsh', 'bash'].includes(shell)) die(`tab completion is for zsh and bash; your shell is ${shell}`);
  const paths = homePaths();
  const script = path.join(paths.home, `completion.${shell}`);
  const rc = path.join(process.env.HOME, shell === 'zsh' ? '.zshrc' : '.bashrc');
  const line = `[ -f ${JSON.stringify(script)} ] && source ${JSON.stringify(script)}  # ih tab completion`;
  const have = fs.existsSync(rc) ? fs.readFileSync(rc, 'utf8') : '';
  if (!have.includes(script)) fs.appendFileSync(rc, `${have && !have.endsWith('\n') ? '\n' : ''}${line}\n`);
  // The script itself is written fresh each time, so `ih completion install` also updates it.
  return { script, rc, shell, added: !have.includes(script) };
}

const commands = {
  async help() { console.log(HELP); },
  async __complete(words) {
    const { shellCompletions } = await import('../src/complete.js');
    const out = await shellCompletions(await shellSpec(), words.length ? words : ['']);
    if (out) console.log(out);
  },
  async completion([what]) {
    const { ZSH, BASH } = await import('../src/complete.js');
    if (what === 'zsh') return void process.stdout.write(ZSH);
    if (what === 'bash') return void process.stdout.write(BASH);
    if (what !== 'install') die('usage: ih completion install | zsh | bash');
    const { script, rc, shell, added } = installCompletion();
    fs.writeFileSync(script, shell === 'zsh' ? ZSH : BASH);
    console.log(added ? `Added to ${rc}. Open a new terminal (or: source ${rc}), then try: ih <Tab>` : `Already in ${rc}; refreshed ${script}.`);
  },
  async mcp([verb = 'list', name, extra]) {
    const mcp = await import('../src/mcp.js');
    const paths = homePaths();
    const policy = createPolicy(paths);
    if (policy.problem()) die(policy.problem());
    const all = policy.get().mcp;
    if (verb === 'list') {
      if (!Object.keys(all).length) return console.log('No MCP servers yet. Install one from its folder: ih mcp install <folder> (or /mcp install inside ih)');
      for (const [n, c] of Object.entries(all)) console.log(mcp.summaryOf(n, c));
      const changed = mcp.changedSources(all);
      if (changed.length) console.log(`\nChanged since you installed them: ${changed.join(', ')}. Review with: ih mcp update <name>`);
      return;
    }
    const need = () => { if (!all[name]) die(name ? `there is no MCP server called ${name}` : `usage: ih mcp ${verb} <name>`); };
    const servers = mcp.createServers({ root: paths.mcp, config: () => policy.get().mcp, log: e => policy.log(e) });
    const ui = terminalUi();
    try {
      if (verb === 'install' || verb === 'update') {
        if (verb === 'install' && !name) die('usage: ih mcp install <folder or https URL> [name]');
        if (verb === 'update') need();
        const url = verb === 'install' && /^https?:\/\//.test(name) ? name : undefined;
        const from = verb === 'install' && !url ? checkShare(name, { ironHome: paths.home }).path : undefined;
        await mcp.installFlow({ ui, policy, root: paths.mcp, from, url, name: verb === 'update' ? name : extra, update: verb === 'update',
          connect: async n => (await servers.connect(n)).tools });
      } else if (verb === 'remove') {
        need();
        mcp.removeServer({ policy, root: paths.mcp, name });
        console.log(`${name} removed, with its secrets in the Keychain.`);
      } else if (mcp.MODES.includes(verb)) {
        need();
        policy.update(p => { p.mcp[name].mode = verb; });
        console.log(`${name}: ${mcp.MODE_HELP[verb]}`);
      } else if (verb === 'sensitive' && ['on', 'off'].includes(extra)) {
        need();
        policy.update(p => { p.mcp[name].sensitive = extra === 'on'; });
        console.log(`${name}: ${extra === 'on' ? 'sensitive' : 'not sensitive'}`);
      } else if (verb === 'secret') {
        need();
        await mcp.secretFlow({ ui, policy, name, variable: extra });
        console.log('Saved. Running ih sessions pick it up when you /mcp restart it.');
      } else die('usage: ih mcp [list | install <folder> [name] | update|remove <name> | ask|tell|allow <name> | sensitive <name> on|off | secret <name> <VARIABLE>]');
    } finally { ui.close(); await servers.closeAll(); }
  },
  async allow(args) { await editSaved('allow', args); },
  async block(args) { await editSaved('block', args); },
  async remove(args) { await editSaved(null, args); },
  async sites() {
    const { DEFAULT_DENY } = await import('../src/policy.js');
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
    row(!nodeProblem(), `Node ${process.versions.node}`, nodeProblem());
    const root = findPi();
    const version = root && piVersion(root);
    const { error, warning } = root ? checkVersion(version) : {};
    row(root && !error, root ? `pi ${version}${warning ? ' (newer than tested)' : ''}` : 'pi', error || 'npm install -g @earendil-works/pi-coding-agent');
    const a = await box.available();
    row(a.ok, 'Docker is running', a.reason);
    if (a.ok) row(await box.imageReady(), 'sandbox image built', 'built on first `ih`, or: ih build');
    const policy = createPolicy(paths);
    row(!policy.problem(), 'settings (policy.json)', policy.problem());
    const { createVoice } = await import('../src/voice.js');
    const why = createVoice({ config: () => policy.get().voice, modelsDir: paths.models }).problem();
    // Dictation is optional, so it doesn't fail the check.
    console.log(`${why ? '-' : '✓'} dictation, optional (hold space)${why ? `  — ${why}` : ''}`);
    const { correct } = policy.get().voice;
    if (correct) console.log(`  dictation correction is on: your words go to ${correct.url || `pi provider ${correct.provider}`} (${correct.model})`);
    process.exitCode = bad ? 1 : 0;
  },
  async update(args) {
    if (args.length) die('usage: ih update  (it updates IronHarness; for pi\'s own packages run `pi update`)');
    console.log('Looking for a newer IronHarness…');
    const { from, to, changes } = await updateSelf();
    if (to) {
      console.log(`Updated IronHarness ${from} -> ${to}`);
      for (const c of changes.slice(0, 15)) console.log(`  - ${c}`);
      if (changes.length > 15) console.log(`  …and ${changes.length - 15} more`);
    } else console.log(`IronHarness ${from} is the newest release.`);
    // The rest is the new version's business, so its code does it, not what this process loaded.
    const r = spawnSync(process.execPath, [path.join(ROOT, 'bin/ironharness.js'), '__finish-update'], { stdio: 'inherit' });
    if (to) console.log('\nSessions already open keep the old version until you quit them.');
    process.exitCode = r.status ?? 1;
  },
  /** After the code is up to date: pi, the sandbox image and tab completion. Does only what is needed. */
  async '__finish-update'() {
    const root = findPi();
    const want = root && piToInstall(piVersion(root));
    if (want) {
      const spec = `@earendil-works/pi-coding-agent@${want}`;
      let global = null;
      try { global = fs.realpathSync(execFileSync('npm', ['root', '-g'], { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim()); } catch { /* no npm */ }
      if (global && within(fs.realpathSync(root), global)) {
        console.log(`\nUpdating pi ${piVersion(root)} -> ${want}, the version this was tested with…`);
        if (spawnSync('npm', ['install', '-g', spec], { stdio: 'inherit' }).status !== 0) console.log(`That didn't work. Try it yourself: npm install -g ${spec}`);
      } else console.log(`\npi ${piVersion(root)} is older than IronHarness was tested with (${want}). It wasn't installed with npm, so update it the way you installed it.`);
    }
    if ((await box.available()).ok && !await box.imageReady()) {
      console.log('\nBuilding the sandbox image (about a minute)…');
      try { await box.buildImage(); } catch (e) { console.log(`${e.message}. Try again with: ih build`); }
    }
    const { ZSH, BASH } = await import('../src/complete.js');
    for (const [shell, script] of [['zsh', ZSH], ['bash', BASH]]) {
      const file = path.join(homePaths().home, `completion.${shell}`);
      if (fs.existsSync(file)) fs.writeFileSync(file, script);
    }
    console.log('');
    await commands.doctor();
  },
  async updates() {
    const { createLatest, findUpdates, PI_PACKAGE } = await import('../src/updates.js');
    const paths = homePaths();
    const root = findPi();
    const have = root && piVersion(root);
    const base = path.join(paths.tools, 'projects');
    // Folders are named <project>-<hash>.
    const projects = Object.fromEntries((fs.existsSync(base) ? fs.readdirSync(base) : []).map(n => [n.replace(/-[0-9a-f]{10}$/, ''), path.join(base, n)]));
    console.log('Asking GitHub, npm and PyPI…');
    const found = await findUpdates({
      latest: createLatest({ cacheFile: path.join(paths.home, 'updates.json'), fresh: true }),
      ownVersion: ownVersion(), piVersion: have, projects, imageCreated: await box.imageCreated(),
    });
    if (found.failed) console.log('Could not reach every registry, so this may be incomplete.');
    console.log(found.self ? `IronHarness ${found.self.latest} is out (you have ${found.self.have}). Update with: ih update` : `IronHarness ${ownVersion()}: ${found.failed ? 'not checked' : 'up to date'}`);
    if (found.pi) {
      const { warning } = checkVersion(found.pi.latest);
      console.log(`pi ${found.pi.latest} is out (you have ${found.pi.have}). Update with: npm install -g ${PI_PACKAGE}`);
      if (warning) console.log('  IronHarness has not been tried with it yet; run `ih doctor` and a quick session after updating.');
    } else console.log(have ? `pi ${have}: ${found.failed ? 'not checked' : 'up to date'}` : 'pi: not installed');
    for (const project of new Set(found.tools.map(t => t.project))) {
      console.log(`\nTools the agent installed for "${project}" (to update, start ih there and ask it to):`);
      for (const t of found.tools.filter(t => t.project === project)) console.log(`  ${t.name} ${t.have} -> ${t.latest}  (${t.kind})`);
    }
    if (!found.tools.length) console.log('Agent-installed npm and Python tools: nothing out of date. (Go and Rust ones are not checked.)');
    console.log(found.imageDays ? `\nThe sandbox image is ${found.imageDays} days old. Refresh its packages with: ih build --pull` : 'Sandbox image: recent');
  },
  async 'voice-setup'() {
    const paths = homePaths();
    const { model: set } = createPolicy(paths).get().voice;
    const model = /^ggml-[\w.-]+\.bin$/.test(set) ? set : 'ggml-small.en.bin';
    const dest = path.join(paths.models, model);
    if (!fs.existsSync(dest)) {
      const want = MODEL_SHA256[model];
      if (!want) die(`no known checksum for ${model}; use one of ${Object.keys(MODEL_SHA256).join(', ')}, or put the file in ${paths.models} yourself`);
      console.log(`Downloading ${model} (OpenAI's Whisper, via whisper.cpp on Hugging Face) to ${dest}…`);
      const part = `${dest}.part`;
      const r = spawnSync('curl', ['-fL', '--progress-bar', '-o', part, MODEL_URL + encodeURIComponent(model)], { stdio: 'inherit' });
      if (r.status !== 0) die(`download failed${r.error ? `: ${r.error.message}` : ''}`);
      const hash = crypto.createHash('sha256');
      for await (const chunk of fs.createReadStream(part)) hash.update(chunk);
      if (hash.digest('hex') !== want) { fs.rmSync(part, { force: true }); die(`${model} did not match its known checksum; deleted it`); }
      fs.renameSync(part, dest);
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
