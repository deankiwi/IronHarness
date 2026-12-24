// `ih update`: move the folder IronHarness runs from (a git clone) to the newest release.
// Releases are the vX.Y.Z tags on GitHub, so you get tested versions, not every push.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { newer } from './updates.js';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REPO = process.env.IRONHARNESS_REPO || 'https://github.com/deankiwi/IronHarness.git';
const run = promisify(execFile);

export const ownVersion = (root = ROOT) => JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version;

async function git(root, args, timeout = 60_000) {
  // Never stop to ask for a password, and never act on another repository named in the environment.
  const { GIT_DIR, GIT_WORK_TREE, GIT_INDEX_FILE, ...env } = process.env;
  const { stdout } = await run('git', ['-c', 'core.hooksPath=/dev/null', ...args], { cwd: root, timeout, env: { ...env, GIT_TERMINAL_PROMPT: '0' } });
  return stdout.trim();
}

/** The newest released version, e.g. "0.5.0", or null if there are none. Throws if it can't ask. */
export async function latestRelease({ root = ROOT, repo = REPO, timeout = 60_000 } = {}) {
  const tags = await git(root, ['ls-remote', '--tags', '--refs', repo, 'v*'], timeout);
  return [...tags.matchAll(/refs\/tags\/v(\d+\.\d+\.\d+)$/gm)].map(m => m[1]).reduce((best, v) => !best || newer(v, best) ? v : best, null);
}

/**
 * Move to the newest release. Returns { from, to, changes }, with `to` null if there is nothing newer.
 * Throws a readable Error, leaving the folder as it was, if that would touch work of your own.
 */
export async function updateSelf({ root = ROOT, repo = REPO } = {}) {
  const from = ownVersion(root);
  let top;
  try { top = await git(root, ['rev-parse', '--show-toplevel']); } catch { /* not a clone */ }
  if (!top || fs.realpathSync(top) !== fs.realpathSync(root)) throw new Error(`${root} is not a git clone, so it can't update itself. Install it again as the README says.`);
  let version;
  try { version = await latestRelease({ root, repo }); }
  catch (e) { throw new Error(`could not ask GitHub for the newest release: ${(e.stderr || e.message).trim().split('\n').pop()}`); }
  if (!newer(version, from)) return { from, to: null, changes: [] };

  const branch = await git(root, ['branch', '--show-current']);
  if (branch && branch !== 'main') throw new Error(`${version} is out, but ${root} is on the branch ${branch}. Switch to main there first: git switch main`);
  if (await git(root, ['status', '--porcelain', '--untracked-files=no'])) throw new Error(`${version} is out, but you have changed files in ${root}. Commit, stash or undo them first (git status shows them).`);
  const tag = `refs/tags/v${version}`;
  await git(root, ['fetch', '--no-tags', repo, `${tag}:${tag}`], 5 * 60_000);
  const before = await git(root, ['rev-parse', 'HEAD']);
  const contains = (a, b) => git(root, ['merge-base', '--is-ancestor', a, b]).then(() => true, () => false);
  if (!await contains('HEAD', tag)) throw new Error(`${version} is out, but ${root} has commits that are not in it. Bring them together yourself: git merge v${version}`);
  // Staying on main keeps `git pull` working too.
  await git(root, branch ? ['merge', '--ff-only', tag] : ['checkout', '--detach', tag]);
  const log = await git(root, ['log', '--no-merges', '--format=%s', `${before}..HEAD`]);
  return { from, to: version, changes: log.split('\n').filter(s => s && !/^(Backlog|Tidy|CI)\b/.test(s)) };
}
