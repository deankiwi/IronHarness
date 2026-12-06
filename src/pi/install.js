// Installs pi into <repo>/vendor (no install scripts) and returns the bin path.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const PI_PACKAGE = '@earendil-works/pi-coding-agent';
export const VENDOR_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../vendor');

export function piBin(vendorDir = VENDOR_DIR) {
  return path.join(vendorDir, 'node_modules/.bin/pi');
}

export function isInstalled(vendorDir = VENDOR_DIR) {
  return fs.existsSync(piBin(vendorDir));
}

// install({ version, force }) -> absolute path of the pi binary.
export function install({ vendorDir = VENDOR_DIR, version = 'latest', force = false, quiet = true } = {}) {
  const bin = piBin(vendorDir);
  if (!force && fs.existsSync(bin)) return bin;
  fs.mkdirSync(vendorDir, { recursive: true });
  execFileSync('npm', ['i', '--ignore-scripts', '--no-audit', '--no-fund', '--prefix', vendorDir, `${PI_PACKAGE}@${version}`],
    { stdio: quiet ? 'ignore' : 'inherit' });
  if (!fs.existsSync(bin)) throw new Error(`pi install finished but ${bin} is missing`);
  return bin;
}
