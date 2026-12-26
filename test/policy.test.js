import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { homePaths } from '../src/home.js';
import { createPolicy } from '../src/policy.js';
import { checkShare, cleanPath } from '../src/paths.js';
import { unsafeProjectFiles } from '../src/guard.js';
import { guards, strayed } from '../src/sandbox.js';
import { createWatch, harmlessChange } from '../src/protect.js';
import { findPi, checkVersion, nodeProblem, unsafeFlag, chosenExtensions, switchedOff, modelSwapped } from '../src/pi.js';
import { execFileSync } from 'node:child_process';
import { cleanTranscript } from '../src/voice.js';

const tmp = () => fs.realpathSync(fs.mkdtempSync(path.join(os.homedir(), '.ih-test-')));

test('two sessions updating the policy do not overwrite each other', t => {
  const dir = tmp(); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const paths = homePaths(dir);
  const a = createPolicy(paths), b = createPolicy(paths);
  a.update(p => p.network.allow.push('a.example'));
  b.update(p => p.network.allow.push('b.example'));
  assert.deepEqual(a.get().network.allow, ['a.example', 'b.example']);
  fs.writeFileSync(paths.policy, '{ half');
  assert.deepEqual(a.get().network.allow, ['a.example', 'b.example'], 'keeps the last good policy');
});

test('pasted paths are understood', () => {
  const home = '/Users/someone';
  assert.equal(cleanPath("'/a/b c'", { home }), '/a/b c');
  assert.equal(cleanPath('/a/b\\ c', { home }), '/a/b c');
  assert.equal(cleanPath('~/x', { home }), '/Users/someone/x');
  assert.equal(cleanPath('file:///a/b%20c', { home }), '/a/b c');
  assert.equal(cleanPath('x', { home, cwd: '/p' }), '/p/x');
});

test('secrets, the home folder and system folders can never be shared', t => {
  const home = tmp(); t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  for (const d of ['.ssh', '.pi', 'proj']) fs.mkdirSync(path.join(home, d));
  fs.writeFileSync(path.join(home, '.ssh/id_rsa'), 'k');
  fs.writeFileSync(path.join(home, '.netrc'), 'k');
  fs.symlinkSync(path.join(home, '.ssh'), path.join(home, 'proj/sneaky'));
  assert.equal(checkShare(path.join(home, 'proj'), { home }).dir, true);
  for (const bad of ['', '.ssh', '.ssh/id_rsa', '.netrc', '.pi', 'proj/sneaky']) assert.throws(() => checkShare(path.join(home, bad), { home }), undefined, bad);
  if (process.platform === 'darwin') for (const bad of ['.SSH', '.Pi/']) assert.throws(() => checkShare(path.join(home, bad), { home }), /protected/, bad);
  for (const bad of ['/', '/etc', '/usr/bin', path.dirname(home)]) assert.throws(() => checkShare(bad, { home }), undefined, bad);
});

test('project files pi would follow out of the project are refused', t => {
  const dir = tmp(); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'AGENTS.md'), 'x');
  fs.symlinkSync('AGENTS.md', path.join(dir, 'CLAUDE.md'));
  assert.equal(unsafeProjectFiles(dir), null);
  fs.rmSync(path.join(dir, 'CLAUDE.md'));
  fs.symlinkSync('/etc/hosts', path.join(dir, 'CLAUDE.md'));
  assert.match(unsafeProjectFiles(dir), /outside the project/);
  fs.rmSync(path.join(dir, 'CLAUDE.md'));
  fs.symlinkSync('/etc/hosts', path.join(dir, 'AGENTS.override.md'));
  assert.match(unsafeProjectFiles(dir), /outside the project/);
  fs.rmSync(path.join(dir, 'AGENTS.override.md'));
  fs.mkdirSync(path.join(dir, 'sub'));
  fs.symlinkSync('/etc/hosts', path.join(dir, 'CLAUDE.md'));
  assert.match(unsafeProjectFiles(path.join(dir, 'sub'), dir), /outside the project/, 'folders of a shared repository count');
  fs.rmSync(path.join(dir, 'CLAUDE.md'));
  // Inside a subfolder project, a link may not reach files that were never shared…
  fs.writeFileSync(path.join(dir, '.env'), 'x');
  fs.symlinkSync('../.env', path.join(dir, 'sub/CLAUDE.md'));
  assert.match(unsafeProjectFiles(path.join(dir, 'sub'), dir), /outside the project/);
  fs.rmSync(path.join(dir, 'sub/CLAUDE.md'));
  // …but may name the instructions file above it, which pi reads anyway.
  fs.writeFileSync(path.join(dir, 'AGENTS.md'), 'x');
  fs.symlinkSync('../AGENTS.md', path.join(dir, 'sub/CLAUDE.md'));
  assert.equal(unsafeProjectFiles(path.join(dir, 'sub'), dir), null);
  fs.symlinkSync(os.tmpdir(), path.join(dir, 'sub/.pi'));
  assert.match(unsafeProjectFiles(path.join(dir, 'sub'), dir), /outside the project/, 'a linked .pi');
  fs.mkdirSync(path.join(dir, '.pi'));
  fs.writeFileSync(path.join(dir, '.pi/settings.json'), '{"sessionDir":"/tmp/x"}');
  assert.match(unsafeProjectFiles(dir), /sessions/);
});

test('whisper noise markers are removed', () => {
  assert.equal(cleanTranscript(' [BLANK_AUDIO] '), '');
  assert.equal(cleanTranscript('Hello there.\n (silence)'), 'Hello there.');
});

test('what git on your Mac would run is held read-only', t => {
  const dir = tmp(); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q', dir]);
  fs.mkdirSync(path.join(dir, '.husky/_'), { recursive: true });
  execFileSync('git', ['-C', dir, 'config', 'core.hooksPath', '.husky/_']);
  const held = guards(dir).filter(([, mode]) => mode === 'ro').map(([p]) => path.relative(dir, p));
  for (const p of ['.git/commondir', '.git/config', '.git/hooks', '.husky']) assert.ok(held.includes(p), p);
  assert.equal(fs.readFileSync(path.join(dir, '.git/commondir'), 'utf8'), '.\n');
  execFileSync('git', ['-C', dir, 'status']);
});

test('a share whose way there was swapped for a link is not mounted again', t => {
  const dir = tmp(); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const app = path.join(dir, 'packages/app'), other = path.join(dir, 'other'), gone = path.join(dir, 'gone');
  fs.mkdirSync(app, { recursive: true });
  fs.mkdirSync(path.join(other, 'app'), { recursive: true });
  assert.deepEqual(strayed([dir, app]), []);
  fs.renameSync(path.join(dir, 'packages'), path.join(dir, 'old'));
  fs.symlinkSync(other, path.join(dir, 'packages'));
  assert.deepEqual(strayed([dir, app, gone]), [app, gone]);
});

test('flags that would step outside the sandbox are refused', () => {
  for (const bad of [['-a'], ['--approve'], ['-e', 'x.ts'], ['--extension', 'builtin:mcp'], ['--tools', 'read,grep'], ['-t', '+grep'], ['-n', '--', '-e', 'x.ts']])
    assert.ok(unsafeFlag(bad), bad.join(' '));
  for (const fine of [[], ['-c'], ['-p', 'hello'], ['--tools', 'read'], ['--model', 'x', '--thinking', 'low']])
    assert.equal(unsafeFlag(fine), null, fine.join(' '));
});

test('pi is found, including from its own installer, and its version checked', t => {
  const dir = tmp(); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const release = path.join(dir, 'install/releases/9.9.9/node_modules/@earendil-works/pi-coding-agent');
  fs.mkdirSync(release, { recursive: true });
  fs.mkdirSync(path.join(dir, 'bin'));
  fs.writeFileSync(path.join(release, 'package.json'), '{"name":"@earendil-works/pi-coding-agent","version":"9.9.9"}');
  fs.writeFileSync(path.join(dir, 'install/current-version'), '9.9.9\n');
  fs.writeFileSync(path.join(dir, 'bin/pi'), '#!/bin/sh\n');
  assert.equal(findPi({ PATH: path.join(dir, 'bin') }), release);
  assert.equal(findPi({ PATH: path.join(dir, 'nothing') }), null);
  assert.ok(checkVersion('0.84.4').error);
  assert.ok(checkVersion('9.9.9').warning);
  assert.deepEqual(checkVersion('1.8.3'), {});
  assert.ok(nodeProblem('20.11.0'));
  assert.equal(nodeProblem('22.19.0'), null);
});

test('only extensions the agent can never edit are loaded', t => {
  const home = tmp(); t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const agentDir = path.join(home, '.pi/agent');
  fs.mkdirSync(path.join(agentDir, 'extensions'), { recursive: true });
  for (const f of ['.pi/agent/extensions/mine.ts', 'project.ts']) fs.writeFileSync(path.join(home, f), '');
  const opts = { home, agentDir };
  assert.deepEqual(chosenExtensions(['~/.pi/agent/extensions/mine.ts', 'builtin:llama.cpp'], opts), [path.join(agentDir, 'extensions/mine.ts'), 'builtin:llama.cpp']);
  assert.throws(() => chosenExtensions(['~/project.ts'], opts), /under ~\/\.pi/);
  fs.symlinkSync(path.join(home, 'project.ts'), path.join(agentDir, 'extensions/link.ts'));
  assert.throws(() => chosenExtensions(['~/.pi/agent/extensions/link.ts'], opts), /under ~\/\.pi/);
  assert.deepEqual(switchedOff(agentDir, []), ['2 extensions']);
  fs.writeFileSync(path.join(agentDir, 'settings.json'), '{"defaultProvider":"local"}');
  assert.match(modelSwapped({ provider: 'anthropic', id: 'x' }, [], agentDir), /"local"/);
  assert.equal(modelSwapped({ provider: 'anthropic', id: 'x' }, ['--model', 'y'], agentDir), null);
});

test('a broken settings file is reported and never overwritten', t => {
  const dir = tmp(); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const paths = homePaths(dir);
  fs.writeFileSync(paths.policy, '{ "network": { "mode": "locked" }, }');
  const policy = createPolicy(paths);
  assert.match(policy.problem(), /can't be read/);
  assert.throws(() => policy.update(p => p.network.allow.push('x.example')), /can't be read/);
  assert.match(fs.readFileSync(paths.policy, 'utf8'), /locked/);
});

test('git config changes made while an agent runs: new remotes stay, anything that runs is undone', t => {
  const dir = tmp(); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'config');
  const base = '[core]\n\tbare = false\n[remote "origin"]\n\turl = https://example.com/a.git\n';
  fs.writeFileSync(file, base);
  const undone = [];
  const watch = createWatch({ keepDir: path.join(dir, 'undone'), onRestore: f => undone.push(f) });
  watch.add([{ file, config: true }, { file: path.join(dir, 'config.worktree'), config: true }]);
  const more = `${base}[remote "fork"]\n\turl = https://example.com/b.git\n[branch "x"]\n\tremote = fork\n`;
  fs.writeFileSync(file, more);
  assert.deepEqual(watch.check(), []);
  for (const bad of ['[core]\n\tfsmonitor = touch x\n', '[include]\n\tpath = ../x\n', '[remote "e"]\n\turl = ext::sh -c x\n', '[alias]\n\tst = !x\n', '[broken']) {
    fs.writeFileSync(file, more + bad);
    assert.deepEqual(watch.check(), [file], bad);
    assert.equal(fs.readFileSync(file, 'utf8'), more);
  }
  assert.ok(!harmlessChange(base, base.replace('a.git', 'evil.git')), 'repointing a remote');
  fs.writeFileSync(path.join(dir, 'config.worktree'), '[core]\n\tfsmonitor = x\n');
  watch.stop();
  assert.ok(!fs.existsSync(path.join(dir, 'config.worktree')));
  assert.ok(fs.readdirSync(path.join(dir, 'undone')).length > 0);
});

test('submodule pointers, included config and parents of hooks are protected', t => {
  const dir = tmp(); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const git = (...a) => execFileSync('git', ['-c', 'protocol.file.allow=always', '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { stdio: 'pipe' });
  const lib = path.join(dir, 'lib'), top = path.join(dir, 'top');
  for (const r of [lib, top]) { git('init', '-q', r); git('-C', r, 'commit', '-qm', 'x', '--allow-empty'); }
  git('-C', top, 'submodule', 'add', '-q', lib, 'vendor/lib');
  git('-C', top, 'config', 'core.hooksPath', 'tools/githooks');
  git('-C', top, 'config', 'include.path', '../shared.gitconfig');
  const held = guards(top);
  const modes = new Map(held.map(([p, m]) => [path.relative(top, p), m]));
  assert.equal(modes.get('tools/githooks'), 'ro');
  assert.equal(modes.get('vendor/lib/.git'), 'ro');
  for (const parent of ['tools', 'vendor', 'vendor/lib', '.git/modules', '.git/modules/vendor']) assert.equal(modes.get(parent), 'rw', parent);
  assert.ok(held.watch.some(w => w.file === path.join(top, 'shared.gitconfig')), 'an include that does not exist yet');
  git('-C', top, 'status');
});

test('a look-alike instructions file is judged as the Mac would open it', t => {
  const dir = tmp(); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.symlinkSync('/etc/hosts', path.join(dir, 'AGENTſ.md'));
  if (fs.existsSync(path.join(dir, 'AGENTS.md'))) assert.match(unsafeProjectFiles(dir), /outside the project/);
});

test('undoing a change never reaches through a folder swapped for a link', t => {
  const dir = tmp(); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const inside = path.join(dir, 'packages'), outside = path.join(dir, 'outside');
  for (const d of [inside, outside]) fs.mkdirSync(d);
  fs.writeFileSync(path.join(inside, 'config'), 'ours');
  for (const f of ['config', 'config.worktree']) fs.writeFileSync(path.join(outside, f), 'not ours');
  const watch = createWatch();
  watch.add([{ file: path.join(inside, 'config') }, { file: path.join(inside, 'config.worktree') }]);
  fs.renameSync(inside, path.join(dir, 'old'));
  fs.symlinkSync(outside, inside);
  watch.stop();
  for (const f of ['config', 'config.worktree']) assert.equal(fs.readFileSync(path.join(outside, f), 'utf8'), 'not ours', f);
});
