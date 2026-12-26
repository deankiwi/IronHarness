// A read-only mount of a single file only holds for that exact spelling: the Mac ignores letter case,
// so `.git/Config` in the sandbox reaches the real `.git/config`. Files that decide what your Mac runs
// are therefore watched as well, and put back. (Folders mounted read-only don't have this gap.)
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { realPath } from './paths.js';

const EVERY_MS = 250;

// What you might reasonably add yourself, from another terminal, while an agent is running.
const HARMLESS = /^(remote\..+\.(url|fetch|pushurl|push|tagopt|prune|gh-resolved)|branch\..+\.(remote|merge|rebase|vscode-merge-base|github-pr-owner-number)|submodule\..+\.(url|active|branch)|user\.(name|email|signingkey)|lfs\.repositoryformatversion|lfs\..+\.access)$/;

/** key -> values, as git reads them (without following includes), or null if git can't. */
export function configEntries(text) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ih-config-'));
  try {
    const file = path.join(dir, 'config');
    fs.writeFileSync(file, text);
    const out = execFileSync('git', ['config', '--file', file, '--null', '--list'], { stdio: ['ignore', 'pipe', 'ignore'] }).toString();
    const map = new Map();
    for (const item of out.split('\0').filter(Boolean)) {
      const at = item.indexOf('\n');
      const key = at < 0 ? item : item.slice(0, at);
      map.set(key, [...(map.get(key) || []), at < 0 ? '' : item.slice(at + 1)]);
    }
    return map;
  } catch { return null; }
  finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

/** May a git config change from `before` to `after`? Only by adding harmless things, or removing. */
export function harmlessChange(before, after) {
  const was = configEntries(before ?? ''), now = configEntries(after);
  if (!was || !now) return false;
  for (const [key, values] of now) {
    const old = was.get(key) || [];
    const added = values.filter(v => !old.includes(v));
    if (!added.length) continue;
    // A new setting only: repointing an existing remote would send your next push elsewhere.
    // "ext::cmd" and friends are URLs that run programs.
    if (old.length || !HARMLESS.test(key) || added.some(v => v.includes('::') || v.startsWith('-'))) return false;
  }
  return true;
}

const read = file => {
  try { return fs.lstatSync(file).isFile() ? fs.readFileSync(file, 'utf8') : false; } // false: something else is there
  catch { return null; }                                                             // null: nothing there
};

// Where the file's folder really is, or null if it doesn't exist.
const folderOf = file => { try { return realPath(path.dirname(file)); } catch { return null; } };

/**
 * `keepDir` receives a copy of anything that is undone. `onRestore(file, copy)` is told about it.
 */
export function createWatch({ keepDir, onRestore = () => {} } = {}) {
  const files = new Map(); // path -> { text: string | null, config, at }
  let timer = null;

  function check() {
    const restored = [];
    for (const [file, f] of files) {
      // A folder on the way was swapped for a link: this is now some other file, not ours to change.
      if (f.at && folderOf(file) !== f.at) continue;
      const now = read(file);
      if (now === f.text) continue;
      if (f.config && typeof now === 'string' && harmlessChange(f.text, now)) { f.text = now; continue; }
      let copy = null;
      try {
        if (typeof now === 'string' && keepDir) {
          fs.mkdirSync(keepDir, { recursive: true, mode: 0o700 });
          copy = path.join(keepDir, `${Date.now()}-${path.basename(file)}`);
          fs.writeFileSync(copy, now, { mode: 0o600 });
        }
        if (f.text === null) fs.rmSync(file, { recursive: true, force: true });
        else {
          // Write in place where possible (the mount follows the file), but never through a link.
          if (now === false) fs.rmSync(file, { recursive: true, force: true });
          fs.writeFileSync(file, f.text);
        }
      } catch { continue; } // try again next time
      restored.push(file);
      onRestore(file, copy);
    }
    return restored;
  }

  return {
    /** Remember each file as it is now. Ones already watched keep what was first seen. */
    add(list) {
      for (const { file, config = false } of list) {
        if (files.has(file)) continue;
        const text = read(file);
        if (text !== false) files.set(file, { text, config, at: folderOf(file) });
      }
      if (!timer && files.size) { timer = setInterval(check, EVERY_MS); timer.unref(); }
    },
    check,
    stop() { clearInterval(timer); timer = null; check(); files.clear(); },
  };
}
