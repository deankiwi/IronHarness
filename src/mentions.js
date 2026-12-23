// What you name in a message: folders and files on your Mac, sites, services on localhost. Spotted as
// you press Enter, so you can be asked about access there and then, before the agent runs into it.
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { cleanPath, within } from './paths.js';

// More than this many new ones is a pasted log or article, not things you're pointing the agent at.
export const MANY = 3;

const trimEnd = s => s.replace(/[.,:;!?)\]}>'"*_…]+$/, '');

/**
 * Paths in your home folder (or /Users, /Volumes) named in `text`. Returns { found, missing }: absolute
 * paths that exist, and ones in your home folder that don't (likely a typo).
 */
export function mentionedPaths(text, { cwd, home = os.homedir(), exists = fs.existsSync } = {}) {
  const found = new Set(), missing = new Set();
  const start = /(?<=^|[\s"'`(\[<@=:])(?:file:\/\/)?(?:~\/|\.\.\/|\/(?:Users|Volumes|home)\/)/g;
  const resolve = raw => cleanPath(raw, { home, cwd });
  for (const line of String(text).split('\n')) {
    let past = 0; // don't look for a second path inside one already read
    for (const m of line.matchAll(start)) {
      if (m.index < past) continue;
      const rest = line.slice(m.index), before = line[m.index - 1];
      const close = /["'`]/.test(before || '') ? rest.indexOf(before) : -1;
      let raw = close > 0 ? rest.slice(0, close) : null;
      if (raw === null) {
        // Unquoted names can have spaces ("~/My Notes/a.md"): the longest reading that exists wins.
        const ends = [...rest.matchAll(/(?<!\\)(?=\s|$)/g)].map(e => e.index).slice(0, 8);
        const reads = ends.reverse().flatMap(e => [rest.slice(0, e), trimEnd(rest.slice(0, e))]);
        raw = reads.find(r => exists(resolve(r))) ?? trimEnd(rest.slice(0, ends.at(-1)));
      }
      // Compiler and stack-trace style: file.ts:12:3
      if (!exists(resolve(raw))) raw = raw.replace(/(:\d+){1,2}$/, '');
      past = m.index + raw.length;
      const p = resolve(raw);
      if (/[*{$<…]|\.\.\./.test(raw)) continue; // a pattern or placeholder
      if (exists(p)) found.add(p);
      else if (within(p, home)) missing.add(p);
    }
  }
  return { found: [...found], missing: [...missing] };
}

/** Sites and localhost ports named as URLs (or as localhost:8000). Returns [{ host, port }]. */
export function mentionedSites(text) {
  const seen = new Map();
  for (const [raw] of String(text).matchAll(/https?:\/\/[^\s"'`<>]+|(?<![\w.\/-])(?:localhost|127\.0\.0\.1):\d+/gi)) {
    let u;
    try { u = new URL(trimEnd(/^http/i.test(raw) ? raw : `http://${raw}`)); } catch { continue; }
    const site = { host: u.hostname, port: Number(u.port) || (u.protocol === 'https:' ? 443 : 80) };
    seen.set(`${site.host}:${site.port}`, site);
  }
  return [...seen.values()];
}

/** Is anything listening on this Mac's localhost:<port>? */
export async function listening(port, ms = 300) {
  const knock = host => new Promise(done => {
    const s = net.connect({ host, port });
    const end = yes => { s.destroy(); done(yes); };
    s.setTimeout(ms, () => end(false));
    s.on('connect', () => end(true)).on('error', () => end(false));
  });
  return (await Promise.all(['127.0.0.1', '::1'].map(knock))).some(Boolean);
}
