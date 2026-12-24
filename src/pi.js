// Fitting around the pi you already have: finding it, refusing the flags that would step outside the
// sandbox, loading the plugins you chose, and saying what is switched off.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { cleanPath, realPath, within } from './paths.js';

const NAME = '@earendil-works/pi-coding-agent';
const OLDEST = [1, 0], NEWEST_TESTED = [1, 10];
// IronHarness's own tools: the first four act in the sandbox; the rest only ever ask you, open read-only access you approve, or read
// this project's past conversations.
export const SANDBOXED_TOOLS = ['read', 'write', 'edit', 'bash', 'request_access', 'request_docker', 'request_kubernetes', 'history'];

const isPi = dir => { try { return JSON.parse(fs.readFileSync(path.join(dir, 'package.json'))).name === NAME; } catch { return false; } };

/** The installed pi package (the one your `pi` command runs), or null. */
export function findPi(env = process.env) {
  const onPath = (env.PATH || '').split(path.delimiter).map(d => path.join(d, 'pi'));
  for (const bin of [env.IRONHARNESS_PI, ...onPath].filter(Boolean)) {
    let dir;
    try { dir = path.dirname(fs.realpathSync(bin)); } catch { continue; }
    // pi.dev's installer puts a shell script in bin/ and the package under ../install/releases/.
    try {
      const install = path.join(dir, '../install');
      const release = path.join(install, 'releases', fs.readFileSync(path.join(install, 'current-version'), 'utf8').trim(), 'node_modules', NAME);
      if (isPi(release)) return release;
    } catch { /* not that layout */ }
    for (; dir !== path.dirname(dir); dir = path.dirname(dir)) if (isPi(dir)) return dir;
  }
  return null;
}

export const piVersion = root => JSON.parse(fs.readFileSync(path.join(root, 'package.json'))).version;

const older = (a, b) => a[0] < b[0] || (a[0] === b[0] && a[1] < b[1]);

/** { error } if this pi can't work, { warning } if it is newer than what was tried, else {}. */
export function checkVersion(version) {
  const v = version.split('.').map(Number);
  if (older(v, OLDEST)) return { error: `pi ${version} is too old; IronHarness needs ${OLDEST.join('.')} or later: npm install -g ${NAME}` };
  if (older(NEWEST_TESTED, v)) return { warning: `pi ${version} is newer than IronHarness was tested with (${NEWEST_TESTED.join('.')}). It relies on pi internals, so check \`ih doctor\` and \`/sandbox\` still behave.` };
  return {};
}

/** The pi release line to move to when yours is older than what IronHarness was tested with, e.g. "1.10", or null. */
export const piToInstall = version => older(version.split('.').map(Number), NEWEST_TESTED) ? NEWEST_TESTED.join('.') : null;

/** Why Node can't run this, or null. */
export function nodeProblem(version = process.versions.node) {
  const [major, minor] = version.split('.').map(Number);
  return major > 22 || (major === 22 && minor >= 19) ? null : `Node ${version} is too old; IronHarness needs 22.19 or later.`;
}

/** Your flags go to pi, except the ones that would run things on your Mac outside the sandbox. */
export function unsafeFlag(args) {
  // Everything is checked, even after "--": pi can take that as another flag's value and carry on.
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '-a' || a === '--approve') return `${a} would trust this folder's .pi settings, which the agent can write and which can run commands on your Mac.`;
    if (a === '-e' || a === '--extension') return `${a} would run an extension on your Mac, outside the sandbox. To load one you trust, see "Plugins" in the README.`;
    if (a === '-t' || a === '--tools') {
      const names = String(args[i + 1] ?? '').split(',').map(s => s.trim()).filter(Boolean);
      if (!names.every(n => SANDBOXED_TOOLS.includes(n))) return `${a} may only name sandboxed tools (${SANDBOXED_TOOLS.join(', ')}); pi's other tools run on your Mac.`;
    }
  }
  return null;
}

export const piDir = (env = process.env) => env.PI_CODING_AGENT_DIR ? cleanPath(env.PI_CODING_AGENT_DIR) : path.join(os.homedir(), '.pi', 'agent');

/**
 * The extensions listed in policy.json, as -e values. They run on your Mac with your permissions,
 * so each must live somewhere the agent can never be given: under ~/.pi (or your pi folder).
 */
export function chosenExtensions(list = [], { home = os.homedir(), agentDir = piDir() } = {}) {
  const safe = [path.join(home, '.pi'), agentDir].map(d => { try { return realPath(d); } catch { return null; } }).filter(Boolean);
  return list.map(entry => {
    if (/^builtin:[\w.-]+$/.test(entry)) return entry;
    let real;
    try { real = realPath(cleanPath(entry, { home })); } catch { throw new Error(`policy.json lists the extension ${entry}, which does not exist`); }
    if (!safe.some(d => within(real, d))) throw new Error(`policy.json lists the extension ${entry}; only ones under ~/.pi are loaded, so the agent can never edit them`);
    return real;
  });
}

const json = file => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } };
const entries = dir => { try { return fs.readdirSync(dir).filter(n => !n.startsWith('.')); } catch { return []; } };

/** What of your own pi setup is switched off here, as words, e.g. ["2 extensions", "MCP servers"]. */
export function switchedOff(agentDir = piDir(), loaded = []) {
  const settings = json(path.join(agentDir, 'settings.json')) || {};
  const count = (n, word) => n ? [`${n} ${word}${n > 1 ? 's' : ''}`] : [];
  const extensions = [...entries(path.join(agentDir, 'extensions')).map(n => path.join(agentDir, 'extensions', n)), ...(settings.extensions || [])]
    .filter(p => !loaded.some(l => within(path.resolve(agentDir, p), l) || within(l, path.resolve(agentDir, p))));
  const mcp = Object.keys(json(path.join(agentDir, 'mcp.json'))?.mcpServers || {}).length;
  return [...count(extensions.length, 'extension'), ...count((settings.packages || []).length, 'package'),
    ...count(entries(path.join(agentDir, 'skills')).length, 'skill'), ...count(mcp, 'MCP server')];
}

/** pi would quietly use another provider if your default one isn't there. Returns a warning, or null. */
export function modelSwapped(model, args, agentDir = piDir()) {
  if (!model || args.some(a => ['--model', '--provider', '--models', '-c', '--continue', '-r', '--resume', '--session', '--fork'].includes(a))) return null;
  const wanted = json(path.join(agentDir, 'settings.json'))?.defaultProvider;
  if (!wanted || wanted === model.provider) return null;
  return `Your default provider "${wanted}" isn't available inside ih, so this session is using ${model.provider}/${model.id}. ` +
    'Check that is where you want your code to go (providers added by an extension need that extension listed; see README, "Plugins").';
}
