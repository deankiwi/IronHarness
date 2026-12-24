import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { latestRelease, ownVersion, updateSelf } from '../src/selfupdate.js';
import { piToInstall } from '../src/pi.js';
import { summary } from '../src/updates.js';

const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', ...args], { cwd, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();

/** A stand-in for GitHub with 0.9.0 released, and a clone of it. */
function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ih-self-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const repo = path.join(dir, 'github'), root = path.join(dir, 'clone');
  fs.mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  const commit = (message, version) => {
    if (version) fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ version }));
    git(repo, 'add', '.');
    git(repo, 'commit', '-q', '--allow-empty', '-m', message);
    if (version) git(repo, 'tag', '-a', `v${version}`, '-m', message);
  };
  commit('First', '0.9.0');
  git(dir, 'clone', '-q', repo, root);
  return { repo, root, commit };
}

test('moves to the newest release, not to unreleased work, and stays on main', async t => {
  const { repo, root, commit } = setup(t);
  assert.deepEqual(await updateSelf({ repo, root }), { from: '0.9.0', to: null, changes: [] });
  commit('Unreleased');
  assert.equal((await updateSelf({ repo, root })).to, null);
  commit('Tidy: notes');
  commit('Something new', '0.10.0');
  git(repo, 'tag', 'v0.11.0-beta.1');
  commit('Not released yet');
  assert.equal(await latestRelease({ repo, root }), '0.10.0');
  assert.deepEqual(await updateSelf({ repo, root }), { from: '0.9.0', to: '0.10.0', changes: ['Something new', 'Unreleased'] });
  assert.equal(ownVersion(root), '0.10.0');
  assert.equal(git(root, 'branch', '--show-current'), 'main');
  git(root, 'pull', '-q', '--ff-only');
});

test('your own work in the folder is never touched', async t => {
  const { repo, root, commit } = setup(t);
  commit('New', '1.0.0');
  const head = git(root, 'rev-parse', 'HEAD');
  fs.writeFileSync(path.join(root, 'package.json'), '{"version":"0.9.0","mine":true}');
  await assert.rejects(updateSelf({ repo, root }), /changed files/);
  assert.match(fs.readFileSync(path.join(root, 'package.json'), 'utf8'), /mine/);
  git(root, 'checkout', '-q', '.');
  git(root, 'switch', '-q', '-c', 'idea');
  await assert.rejects(updateSelf({ repo, root }), /branch idea/);
  git(root, 'switch', '-q', 'main');
  assert.equal(git(root, 'rev-parse', 'HEAD'), head);
  git(root, 'commit', '-q', '--allow-empty', '-m', 'Mine');
  await assert.rejects(updateSelf({ repo, root }), /commits that are not in it/);
  assert.equal(git(root, 'log', '-1', '--format=%s'), 'Mine');
});

test('says why when it cannot update', async t => {
  const { repo, root } = setup(t);
  await assert.rejects(updateSelf({ repo: `${repo}-gone`, root }), /could not ask GitHub/);
  fs.rmSync(path.join(root, '.git'), { recursive: true });
  await assert.rejects(updateSelf({ repo, root }), /not a git clone/);
});

test('pi is moved only when older than the tested version, and a new release is announced', () => {
  assert.match(piToInstall('1.0.0'), /^\d+\.\d+$/);
  assert.equal(piToInstall('99.0.0'), null);
  assert.equal(piToInstall(`${piToInstall('1.0.0')}.3`), null);
  assert.equal(summary({ self: { have: '0.4.0', latest: '0.5.0' }, pi: null, tools: [], imageDays: null }), 'IronHarness 0.5.0 is out (you have 0.4.0). Quit and run `ih update`.');
});
