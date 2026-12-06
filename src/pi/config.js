// Writes pi's config into paths.piAgent (PI_CODING_AGENT_DIR). Regenerated at every launch,
// so edits the agent makes to its own config do not persist. Policy lives on the host
// (gateway + proxy), never in these files.
import fs from 'node:fs';
import path from 'node:path';

export const MODEL_BASE_URL = 'http://model.cage.internal/v1';
export const MCP_URL = 'http://mcp.cage.internal/mcp';
export const PROVIDER = 'cage';
export const MODEL = 'cage-mock';

export function models() {
  return {
    providers: {
      [PROVIDER]: {
        name: 'pi-cage (fake local model)',
        baseUrl: MODEL_BASE_URL,
        api: 'openai-completions',
        apiKey: 'not-a-real-key',
        compat: { supportsDeveloperRole: false, supportsReasoningEffort: false },
        models: [{
          id: MODEL, name: 'cage-mock (FAKE model)', reasoning: false, input: ['text'],
          contextWindow: 32000, maxTokens: 4096,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        }],
      },
    },
  };
}

export function settings() {
  return {
    defaultProvider: PROVIDER,
    defaultModel: MODEL,
    defaultThinkingLevel: 'off',
    // Never load project-local .pi settings/MCP/extensions/skills from the workspace.
    defaultProjectTrust: 'never',
    extensions: [],
    packages: [],
  };
}

export function mcp({ exposure = 'direct' } = {}) {
  return {
    mcpServers: {
      cage: {
        url: MCP_URL,
        exposure,
        description: 'Host tools via the pi-cage gateway. The user enables or disables them on the host.',
      },
    },
  };
}

// Files/dirs the agent could use to load code or pre-approve trust; wiped on each launch.
const VOLATILE = ['extensions', 'skills', 'prompts', 'themes', 'trust.json', 'SYSTEM.md', 'APPEND_SYSTEM.md'];

export function writeConfig(paths, opts = {}) {
  const dir = paths.piAgent;
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const f of VOLATILE) fs.rmSync(path.join(dir, f), { recursive: true, force: true });
  const write = (name, obj) => {
    const p = path.join(dir, name);
    fs.rmSync(p, { force: true }); // replace symlinks the agent may have planted
    fs.writeFileSync(p, JSON.stringify(obj, null, 2) + '\n', { mode: 0o600 });
  };
  write('models.json', models());
  write('settings.json', settings());
  write('mcp.json', mcp(opts));
  return dir;
}

// Env and args for launching pi. agentDir is where piAgent appears to pi (e.g. the sandbox mount).
export function piEnv({ agentDir, proxy } = {}) {
  const env = { PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: '1', PI_SKIP_VERSION_CHECK: '1' };
  if (proxy) Object.assign(env, { HTTP_PROXY: proxy, HTTPS_PROXY: proxy, http_proxy: proxy, https_proxy: proxy, NO_PROXY: '', no_proxy: '' });
  return env;
}

export const PI_ARGS = ['--no-approve'];
