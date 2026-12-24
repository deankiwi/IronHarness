// What has a newer version: IronHarness, pi, the sandbox image, and the tools agents installed for themselves.
// It only tells you; nothing is installed. Asking sends package names to npm and PyPI, and asks GitHub for
// IronHarness's release tags.
import fs from 'node:fs';
import path from 'node:path';
import { within } from './paths.js';

export const PI_PACKAGE = '@earendil-works/pi-coding-agent';
const DAY = 24 * 60 * 60_000;
const IMAGE_OLD_DAYS = 30;
const NPM_NAME = /^(@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*$/i;

/** Is version `a` newer than `b`? Pre-releases don't count as newer. */
export function newer(a, b) {
  if (!/^\d+(\.\d+)*(\.post\d+)?$/.test(a || '')) return false;
  const x = a.split('.').map(n => parseInt(n.replace('post', ''), 10)), y = String(b).split('.').map(n => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0);
  return false;
}

// The agent can write anything in its tools folder, links included, so nothing outside it is read.
function inside(root, p) {
  try { const real = fs.realpathSync(p); return within(real, root) ? real : null; } catch { return null; }
}
const list = (root, dir) => { try { return inside(root, dir) ? fs.readdirSync(dir) : []; } catch { return []; } };

/** What was installed on purpose in one tools folder: [{ kind: 'npm' | 'pypi', name, version }]. */
export function installedTools(toolsDir) {
  let root;
  try { root = fs.realpathSync(toolsDir); } catch { return []; }
  const found = [];

  const modules = path.join(root, 'npm/lib/node_modules');
  const names = list(root, modules).flatMap(n => n.startsWith('@') ? list(root, path.join(modules, n)).map(m => `${n}/${m}`) : [n]);
  for (const name of names) {
    const file = inside(root, path.join(modules, name, 'package.json'));
    if (!file || !NPM_NAME.test(name)) continue;
    try {
      const { version } = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (typeof version === 'string') found.push({ kind: 'npm', name, version });
    } catch { /* half installed */ }
  }

  const sitePackages = lib => list(root, lib).filter(n => n.startsWith('python')).map(n => path.join(lib, n, 'site-packages'));
  const distInfo = (site, wanted) => {
    for (const entry of list(root, site)) {
      const m = /^([A-Za-z0-9_.]+)-([0-9][\w.]*)\.dist-info$/.exec(entry);
      if (m && wanted(m[1].replace(/_/g, '-').toLowerCase(), path.join(site, entry))) found.push({ kind: 'pypi', name: m[1].replace(/_/g, '-').toLowerCase(), version: m[2] });
    }
  };
  // pip marks what you asked for, as opposed to what came along with it.
  for (const site of sitePackages(path.join(root, 'py/lib'))) distInfo(site, (_name, dir) => fs.existsSync(path.join(dir, 'REQUESTED')));
  for (const tool of list(root, path.join(root, 'uv/tools'))) {
    for (const site of sitePackages(path.join(root, 'uv/tools', tool, 'lib'))) distInfo(site, name => name === tool.toLowerCase().replace(/_/g, '-'));
  }
  return found;
}

async function fetchLatest(kind, name) {
  if (kind === 'release') return (await import('./selfupdate.js')).latestRelease({ timeout: 5000 });
  const url = kind === 'npm' ? `https://registry.npmjs.org/${name.replace('/', '%2F')}/latest` : `https://pypi.org/pypi/${encodeURIComponent(name)}/json`;
  const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
  if (!res.ok) return null;
  const body = await res.json();
  return (kind === 'npm' ? body.version : body.info?.version) || null;
}

/** Latest versions, remembered for a day in `cacheFile`. `reached` is false if nothing could be asked. */
export function createLatest({ cacheFile, fresh = false, get = fetchLatest, now = Date.now }) {
  let cache = {};
  try { cache = JSON.parse(fs.readFileSync(cacheFile, 'utf8')); } catch { /* first time */ }
  let failed = false;
  return {
    async of(kind, name) {
      const key = `${kind}:${name}`, hit = cache[key];
      if (!fresh && hit && now() - hit.at < DAY) return hit.version;
      let version;
      try { version = await get(kind, name); } catch { failed = true; return hit?.version ?? null; }
      cache[key] = { version, at: now() };
      return version;
    },
    save() { try { fs.writeFileSync(cacheFile, JSON.stringify(cache), { mode: 0o600 }); } catch {} },
    get failed() { return failed; },
  };
}

/**
 * { self, pi: {have, latest} | null, tools: [{ project, kind, name, have, latest }], imageDays: number | null, failed }
 * `projects` maps a label to its tools folder.
 */
export async function findUpdates({ latest, ownVersion = null, piVersion, projects, imageCreated, now = Date.now }) {
  const piLatest = piVersion ? await latest.of('npm', PI_PACKAGE) : null;
  const own = ownVersion ? await latest.of('release', 'ironharness') : null;
  const tools = [];
  for (const [project, dir] of Object.entries(projects)) {
    const checked = await Promise.all(installedTools(dir).map(async t => ({ project, kind: t.kind, name: t.name, have: t.version, latest: await latest.of(t.kind, t.name) })));
    tools.push(...checked.filter(t => newer(t.latest, t.have)));
  }
  latest.save();
  const age = imageCreated ? Math.floor((now() - Date.parse(imageCreated)) / DAY) : NaN;
  return { self: newer(own, ownVersion) ? { have: ownVersion, latest: own } : null, pi: newer(piLatest, piVersion) ? { have: piVersion, latest: piLatest } : null, tools, imageDays: age > IMAGE_OLD_DAYS ? age : null, failed: latest.failed };
}

/** A line or two for startup, or null when there is nothing to say. */
export function summary({ self, pi, tools, imageDays }) {
  const parts = [];
  if (pi) parts.push(`pi ${pi.latest} (you have ${pi.have})`);
  if (tools.length) parts.push(`${tools.length} tool${tools.length > 1 ? 's' : ''} the agent installed here`);
  if (imageDays) parts.push(`the sandbox image is ${imageDays} days old`);
  return [
    self && `IronHarness ${self.latest} is out (you have ${self.have}). Quit and run \`ih update\`.`,
    parts.length && `Updates available: ${parts.join(', ')}. Run \`ih updates\` for how.`,
  ].filter(Boolean).join('\n') || null;
}
