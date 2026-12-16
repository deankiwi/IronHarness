// Everything IronHarness keeps on this Mac lives under one folder. The only parts ever mounted
// into the sandbox are tools/ (things the agent installed for itself).
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Installed tools are code the agent will run, so each project keeps its own: what a wide-open
// agent installs for one never runs in a locked-down agent for another.
export function toolsFor(paths, project) {
  const id = crypto.createHash('sha256').update(project).digest('hex').slice(0, 10);
  const dir = path.join(paths.tools, 'projects', `${path.basename(project).replace(/[^\w.-]+/g, '-').slice(0, 40)}-${id}`);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

export function homePaths(home = process.env.IRONHARNESS_HOME || path.join(os.homedir(), '.ironharness')) {
  const p = {
    home,
    policy: path.join(home, 'policy.json'),
    log: path.join(home, 'log.jsonl'),
    tools: path.join(home, 'tools'),   // persistent tool installs, /ih/tools in the sandbox
    models: path.join(home, 'models'), // whisper.cpp speech models
    mcp: path.join(home, 'mcp'),       // MCP servers you installed, as you approved them
  };
  for (const d of [p.home, p.tools, p.models]) fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  return p;
}
