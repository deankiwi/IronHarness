// Drive a real `ih` with a real model in tmux, answering its questions as a person would.
// Uses its own IronHarness and pi folders, so your saved rules and sessions are left alone.
//
//   import { startIh } from './scripts/live.mjs';
//   const ih = await startIh({ flags: ['--net', 'ask'] });
//   await ih.say('fetch https://example.com'); await ih.until(/Let the agent connect/);
//   ih.key('Down'); ih.key('Enter');   // questions start on "No"; one down is "Yes"
//   await ih.idle(); console.log(ih.screen()); await ih.stop();
//
// Needs tmux, and an OpenRouter key in OPENROUTER_API_KEY or pi's auth.json.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const MODEL = process.env.IH_LIVE_MODEL || 'z-ai/glm-5.3-flash';
const IH = fileURLToPath(new URL('../bin/ironharness.js', import.meta.url));
const wait = ms => new Promise(r => setTimeout(r, ms));
const piKey = () => {
  try { return JSON.parse(fs.readFileSync(path.join(os.homedir(), '.pi/agent/auth.json'))).openrouter.key; }
  catch { throw new Error('no OpenRouter key: set OPENROUTER_API_KEY'); }
};

export async function startIh({ flags = [], model = MODEL, files = {} } = {}) {
  // Under the home folder: the sandbox won't mount macOS temp folders.
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.homedir(), '.ih-live-')));
  const project = path.join(root, 'project');
  for (const d of [project, `${root}/pi`, `${root}/ih`]) fs.mkdirSync(d, { recursive: true });
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(project, name), text);
  const socket = path.basename(root);
  const tmux = (...a) => execFileSync('tmux', ['-L', socket, '-f', '/dev/null', ...a]).toString();
  // The key goes in a private file rather than on a command line, where `ps` would show it.
  fs.writeFileSync(`${root}/env`, `export OPENROUTER_API_KEY='${process.env.OPENROUTER_API_KEY || piKey()}'\n`, { mode: 0o600 });
  const q = s => `'${String(s).replace(/'/g, `'\\''`)}'`;
  const command = [`. ${q(`${root}/env`)};`, `IRONHARNESS_HOME=${q(`${root}/ih`)}`, `PI_CODING_AGENT_DIR=${q(`${root}/pi`)}`,
    'exec', ...[process.execPath, IH, ...flags, '--provider', 'openrouter', '--model', model, '--thinking', 'low'].map(q)].join(' ');
  tmux('new-session', '-d', '-s', 'ih', '-x', '110', '-y', '50', '-c', project, command);

  const screen = (lines = 60) => tmux('capture-pane', '-p', '-J', '-S', `-${lines}`, '-t', 'ih').split('\n').map(l => l.trimEnd()).filter(Boolean).join('\n');
  async function until(pattern, ms = 60_000) {
    const from = Date.now();
    while (Date.now() - from < ms) { if (pattern.test(screen())) return true; await wait(200); }
    throw new Error(`timed out waiting for ${pattern}\n${screen()}`);
  }
  const ih = {
    root, project, screen, until,
    key: k => tmux('send-keys', '-t', 'ih', k),          // 'Enter', 'Escape', 'Down', 'C-c'
    type: text => tmux('send-keys', '-t', 'ih', '-l', text),
    async say(text) { ih.type(text); await wait(300); ih.key('Enter'); await wait(1000); },
    /** Until the screen has stopped changing (finished, or waiting on a question). */
    async idle(quiet = 5000, ms = 180_000) {
      const from = Date.now();
      let seen = '', since = Date.now();
      while (Date.now() - from < ms) {
        const now = screen();
        if (now !== seen) { seen = now; since = Date.now(); } else if (Date.now() - since > quiet) return;
        await wait(500);
      }
    },
    /** What was said and done, from pi's session file. */
    transcript() {
      const dir = `${root}/pi/sessions`;
      return fs.existsSync(dir) ? fs.readdirSync(dir, { recursive: true }).filter(f => f.endsWith('.jsonl')).map(f => fs.readFileSync(path.join(dir, f), 'utf8')).join('') : '';
    },
    log: () => { try { return fs.readFileSync(`${root}/ih/log.jsonl`, 'utf8'); } catch { return ''; } },
    async stop() {
      try { ih.key('Escape'); await wait(500); await ih.say('/quit'); await wait(4000); } catch {}
      try { tmux('kill-server'); } catch {}
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
  await until(/sandboxed/);
  return ih;
}
