// pi reads a few files from the project on your Mac, outside the sandbox: AGENTS.md / CLAUDE.md
// (into the prompt, following symlinks) and `sessionDir` from .pi/settings.json (where it writes).
// The agent can edit the project, so make sure neither points outside it.
import fs from 'node:fs';
import path from 'node:path';
import { within, realPath } from './paths.js';

// Everything pi will load as context, in whatever letter case (macOS doesn't care).
const CONTEXT = /^(agents(\.override)?|claude)\.md$/i;

/** `repo` is the enclosing repository, if the agent may be given it: pi reads its folders too. */
export function unsafeProjectFiles(project, repo = null) {
  const top = repo && within(project, repo) ? repo : project;
  // pi tidies up inside .pi at startup, so a link there would let it change files elsewhere.
  try {
    const dotPi = path.join(project, '.pi');
    if (fs.lstatSync(dotPi).isSymbolicLink() && !within(realPath(dotPi), project)) return `${dotPi} is a link to somewhere outside the project; remove the link first.`;
  } catch { /* none, or dangling */ }
  for (let dir = project; within(dir, top); dir = path.dirname(dir)) {
    for (const name of fs.readdirSync(dir)) {
      if (!CONTEXT.test(name)) continue;
      const p = path.join(dir, name);
      let target;
      try { if (!fs.lstatSync(p).isSymbolicLink()) continue; target = realPath(p); } catch { continue; } // dangling: nothing to read
      // A link may stay inside its own folder, or name an instructions file further up that pi reads anyway.
      const readAnyway = CONTEXT.test(path.basename(target)) && within(dir, path.dirname(target));
      if (!within(target, dir) && !readAnyway) return `${p} is a link to a file outside the project. pi would read it on your Mac and send it to the model; remove the link first.`;
    }
    const settings = path.join(dir, '.pi', 'settings.json');
    let text = '';
    try { text = fs.readFileSync(settings, 'utf8'); } catch { /* none */ }
    if (/sessionDir|\\u/.test(text)) return `${settings} sets where pi writes sessions. Remove "sessionDir" from it first.`;
    if (dir === path.dirname(dir)) break;
  }
  return null;
}
