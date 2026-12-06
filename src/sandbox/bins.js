// Locate helper binaries: $CAGE_<NAME>, then PATH, then the unpacked debs.
import fs from 'node:fs';
import path from 'node:path';

const FALLBACK = '/tmp/claude-1000/pc/root/usr/bin';

export function findBin(name) {
  const env = process.env[`CAGE_${name.toUpperCase()}`];
  if (env) return env;
  for (const dir of [...(process.env.PATH || '').split(':').filter(Boolean), FALLBACK]) {
    const p = path.join(dir, name);
    try { fs.accessSync(p, fs.constants.X_OK); return p; } catch {}
  }
  throw new Error(`${name} not found (set CAGE_${name.toUpperCase()} or install it)`);
}

export function hasBin(name) { try { findBin(name); return true; } catch { return false; } }
