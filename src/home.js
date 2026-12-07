// Everything IronHarness keeps on this Mac lives under one folder. The only parts ever mounted
// into the sandbox are tools/ (things the agent installed for itself).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function homePaths(home = process.env.IRONHARNESS_HOME || path.join(os.homedir(), '.ironharness')) {
  const p = {
    home,
    policy: path.join(home, 'policy.json'),
    log: path.join(home, 'log.jsonl'),
    tools: path.join(home, 'tools'),   // persistent tool installs, /ih/tools in the sandbox
    models: path.join(home, 'models'), // whisper.cpp speech models
  };
  for (const d of [p.home, p.tools, p.models]) fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  return p;
}
