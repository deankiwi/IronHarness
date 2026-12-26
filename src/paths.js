// Which host paths may be mounted into the sandbox, and how to read the paths people paste.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Never shared, even if asked. (Matched against the real path.)
const SECRET_HOME_DIRS = ['.ssh', '.gnupg', '.aws', '.azure', '.kube', '.docker', '.password-store', '.config/gcloud', '.config/gh',
  '.claude', '.pi', '.ironharness', '.local/share/keyrings', 'Library/Keychains', 'Library/Cookies', 'Library/Application Support/Google/Chrome',
  'Library/Application Support/Firefox', 'Library/Safari', 'Library/Messages', 'Library/Mail',
  'Library/Application Support/Arc', 'Library/Application Support/BraveSoftware', 'Library/Application Support/Microsoft Edge',
  // Files of logins, and other tools' sign-ins.
  '.netrc', '.git-credentials', '.config/git/credentials', '.vault-token', '.config/op', '.codex'];
const SYSTEM_DIRS = ['/System', '/usr', '/bin', '/sbin', '/etc', '/private/etc', '/dev', '/proc', '/sys', '/Library', '/Applications'];
// Folders that belong to the sandbox image; mounting a host folder over them would break it.
const IMAGE_DIRS = /^\/(bin|boot|dev|etc|home|ih|lib\w*|mnt|opt|proc|root|run|sbin|sys|tmp|usr|var)?(\/|$)/;

export const within = (p, dir) => p === dir || p.startsWith(dir.endsWith('/') ? dir : dir + '/');
// .native returns the name as stored on disk, so ~/.SSH can't slip past a rule about ~/.ssh.
export const realPath = p => fs.realpathSync.native(p);
const real = p => { try { return realPath(p); } catch { return path.resolve(p); } };

/** Normalise what people paste or drag: ~, quotes, "\ " escapes from Terminal, file:// URLs. */
export function cleanPath(raw, { home = os.homedir(), cwd = process.cwd() } = {}) {
  let p = String(raw ?? '').trim();
  if (!p) return '';
  if ((p.startsWith('"') && p.endsWith('"')) || (p.startsWith("'") && p.endsWith("'"))) p = p.slice(1, -1);
  if (/^file:\/\//i.test(p)) { try { p = decodeURIComponent(new URL(p).pathname); } catch {} }
  p = p.replace(/\\(.)/g, '$1');
  if (p === '~') p = home; else if (p.startsWith('~/')) p = path.join(home, p.slice(2));
  return path.resolve(cwd, p);
}

/**
 * The Mac paths a shell command names that the sandbox can't see. In there they look missing, or, for a
 * folder above a shared one, almost empty: Docker creates bare parent folders for each mount.
 * `mounts` are the shared paths. Returns { hidden, partial }.
 */
export function unseenPaths(command, { mounts, cwd, home = os.homedir(), failed = false }) {
  const text = String(command).replace(/<<-?\s*(['"]?)(\w+)\1[^\n]*\n[\s\S]*?\n\s*\2(?=\s|$)/g, ' ');
  const hidden = new Set(), partial = new Set();
  // A path starts a word: quoted, bare (with "\ " for spaces), or after = : ( < >.
  for (const m of text.matchAll(/(?<=^|[\s=:(<>;|&])(?:"((?:~\/|\.\.|\/)[^"\n]*)"|'((?:~\/|\.\.|\/)[^'\n]*)'|((?:~\/|\.\.|\/)(?:\\.|[^\s"'`;|&()<>\\])*))/g)) {
    const raw = m[1] ?? m[2] ?? m[3].replace(/\\(.)/g, '$1');
    // ~ and .. often mean something real inside the sandbox; only a failure makes them worth a word.
    if (!raw.startsWith('/') && !failed) continue;
    // Up to the first wildcard or variable, whole folders only.
    const wild = raw.search(/[*?[{$]/);
    const known = wild < 0 ? raw : raw.slice(0, raw.lastIndexOf('/', wild) + 1);
    if (!known) continue;
    const p = path.resolve(cwd, known.startsWith('~/') ? path.join(home, known.slice(2)) : known);
    if (![home, '/Users', '/Volumes'].some(d => within(p, d)) || mounts.some(d => within(p, d))) continue;
    (mounts.some(d => within(d, p)) ? partial : hidden).add(p);
  }
  return { hidden: [...hidden], partial: [...partial] };
}

/** Vet an existing host path for mounting. Returns { path, dir } or throws a readable Error. */
export function checkShare(raw, { home = os.homedir(), cwd, ironHome } = {}) {
  const p = cleanPath(raw, { home, cwd });
  if (!p) throw new Error('no path given');
  let rp;
  try { rp = realPath(p); } catch { throw new Error(`${p} does not exist`); }
  const st = fs.statSync(rp);
  if (!st.isDirectory() && !st.isFile()) throw new Error('only regular files and folders can be shared');
  const h = real(home);
  if (rp === '/' || rp === h || rp === path.dirname(h)) throw new Error('that is your whole home folder (or more); pick a project folder');
  const protectedDirs = [...(ironHome ? [real(ironHome)] : []), ...(process.env.PI_CODING_AGENT_DIR ? [real(cleanPath(process.env.PI_CODING_AGENT_DIR, { home }))] : []), ...SECRET_HOME_DIRS.map(d => real(path.join(h, d))), ...SYSTEM_DIRS.map(real)];
  for (const d of protectedDirs) {
    if (within(rp, d)) throw new Error(`${rp} is in a protected location (${d})`);
    if (st.isDirectory() && within(d, rp)) throw new Error(`${rp} contains a protected location (${d}); pick a narrower folder`);
  }
  if (IMAGE_DIRS.test(rp)) throw new Error(`${rp} can't be mounted: the sandbox uses that location itself`);
  // ':' separates the fields of docker's -v flag.
  if (rp.includes(':')) throw new Error(`${rp} has a ":" in its name, which Docker can't mount`);
  return { path: rp, dir: st.isDirectory() };
}
