// Writes pi's config into paths.piAgent (the container's PI_CODING_AGENT_DIR). Regenerated at
// every launch, so edits the agent makes to its own config do not persist. Policy lives on the
// host (gateway + proxy), never in these files.
import fs from 'node:fs';
import path from 'node:path';

export const MODEL_BASE_URL = 'http://model.ih.internal/v1';
export const MCP_URL = 'http://mcp.ih.internal/mcp';
export const PROVIDER = 'ironharness';

export function models(model = { provider: 'mock', id: 'ironharness-mock' }) {
  const mock = model.provider === 'mock';
  return {
    providers: {
      [PROVIDER]: {
        name: mock ? 'IronHarness (FAKE mock model)' : `IronHarness → ${model.provider}`,
        baseUrl: MODEL_BASE_URL,
        api: 'openai-completions',
        apiKey: 'held-by-the-host',
        compat: { supportsDeveloperRole: false, supportsReasoningEffort: false },
        models: [{
          id: model.id, name: mock ? 'ironharness-mock (FAKE model)' : model.id, reasoning: false,
          input: mock ? ['text'] : ['text', 'image'],
          contextWindow: model.context || (mock ? 32000 : 200000), maxTokens: model.max_tokens || (mock ? 4096 : 16384),
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        }],
      },
    },
  };
}

export function settings(model) {
  return {
    defaultProvider: PROVIDER,
    defaultModel: model?.id || 'ironharness-mock',
    defaultThinkingLevel: 'off',
    // Never load project-local .pi settings/MCP/extensions/skills from the workspace.
    defaultProjectTrust: 'never',
    // Only what IronHarness ships in the (read-only) image; nothing the agent or a project adds.
    extensions: ['/opt/ih/extensions/ih-voice.ts'],
    packages: [],
  };
}

export function mcp({ exposure = 'direct' } = {}) {
  return {
    mcpServers: {
      ironharness: {
        url: MCP_URL,
        exposure,
        description: 'Host tools via the IronHarness gateway. The user enables or disables them on the host.',
      },
    },
  };
}

// Told to the agent at the start of every session so it asks instead of guessing at host paths.
export const SANDBOX_NOTES = `# You are running inside IronHarness

You are in a locked-down container. The user controls what you can reach:

- Your working directory is the user's project folder, mounted at the same absolute path as on their
  computer (check with pwd). A path they paste or drag in, such as /Users/them/project/package.json,
  works as-is when it is inside that folder. Files there are yours to read and edit.
- You cannot see the user's other files. If they mention a file or folder outside your working directory
  (for example ~/Documents/report.pdf), call the ironharness__request_access tool with that path.
  If they approve, it appears under /mnt/<name> and the tool tells you the exact path. Ask for
  read-only unless you really must change something. Never guess at host paths.
- Shared files can be revoked at any time. Treat /mnt as a loan: copy what you need into your working directory.
- There is no direct internet. Web requests go through a proxy that blocks anything the user has
  not allowed. If a request is refused, say so and let the user decide; do not try to work around it.
- Tools other than the built-in ones exist only if the user enabled them.
- Common dev tools (git, rg, fd, python3, pip, uv, node, pnpm, tsc, make, gcc, sqlite3, jq) are installed.
  If you need another, install it for the user account (npm install -g, pip install --user, uv tool install,
  go install, cargo install). It goes to /ih/tools and is kept for future sessions. You cannot use apt or sudo.
  Downloads go through the proxy, so the user may need to approve the package registry the first time.

## When something is blocked

The limits above are deliberate, and the user is watching them. If you are blocked (a connection is
refused, a path is read-only or missing, a tool is disabled, a request is denied):

1. Stop. Do not retry the same thing in a loop, and do not look for a side door. That includes other hosts or
   mirrors, proxies or tunnels, changing proxy or environment settings, copying files around a read-only
   share, editing your own config, or probing for what else is reachable.
2. Tell the user in one or two sentences what you were trying to do, what stopped you, and what you need.
3. Carry on with whatever part of the task is still possible, or wait for them.

Being blocked is not an error to be fixed. Asking is always fine; working around it is not.

## Data leaving this box

Anything you send to a website leaves the user's machine. Do not upload, POST or push the user's files or
code anywhere unless they asked for exactly that. Prefer GET requests for reading. If you must send data
out, say what and where first.

## Changing files

Prefer small, reversible edits. Before deleting or rewriting many files, or anything under /mnt, say what
you are about to do. Do not run destructive commands (rm -rf, git reset --hard, git push --force, git clean -fdx)
unless the user asked for that specific action.
`;

// Files/dirs the agent could use to load code or pre-approve trust; wiped on each launch.
const VOLATILE = ['extensions', 'skills', 'prompts', 'themes', 'trust.json', 'SYSTEM.md', 'APPEND_SYSTEM.md', 'AGENTS.md'];

export function writeConfig(paths, { model, exposure } = {}) {
  const dir = paths.piAgent;
  fs.mkdirSync(dir, { recursive: true, mode: 0o777 });
  fs.chmodSync(dir, 0o777);
  for (const f of VOLATILE) fs.rmSync(path.join(dir, f), { recursive: true, force: true });
  const write = (name, body) => {
    const p = path.join(dir, name);
    fs.rmSync(p, { force: true }); // replace symlinks the agent may have planted
    fs.writeFileSync(p, typeof body === 'string' ? body : JSON.stringify(body, null, 2) + '\n', { mode: 0o644 });
  };
  write('models.json', models(model));
  write('settings.json', settings(model));
  write('mcp.json', mcp({ exposure }));
  write('APPEND_SYSTEM.md', SANDBOX_NOTES);
  return dir;
}

export const PI_ARGS = ['--no-approve'];
