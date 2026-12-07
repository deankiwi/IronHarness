// A fingerprint of the installed code (names, sizes, mtimes under src/ and docker/), so the CLI can tell
// when the background service is running older code than what is on disk.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

export function buildId() {
  const h = crypto.createHash('sha1');
  const walk = d => {
    for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else { const s = fs.statSync(p); h.update(`${path.relative(ROOT, p)}:${s.size}:${Math.floor(s.mtimeMs)};`); }
    }
  };
  for (const d of ['src', 'docker']) walk(path.join(ROOT, d));
  return h.digest('hex').slice(0, 12);
}
