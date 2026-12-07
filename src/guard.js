// pi reads a few files from the project on your Mac, outside the sandbox: AGENTS.md / CLAUDE.md
// (into the prompt, following symlinks) and `sessionDir` from .pi/settings.json (where it writes).
// The agent can edit the project, so make sure neither points outside it.
import fs from 'node:fs';
import path from 'node:path';
import { within } from './paths.js';

export function unsafeProjectFiles(project) {
  for (const name of fs.readdirSync(project)) {
    if (!/^(agents|claude)(\.local)?\.md$/i.test(name)) continue;
    const p = path.join(project, name);
    try {
      if (fs.lstatSync(p).isSymbolicLink() && !within(fs.realpathSync(p), project))
        return `${p} is a link to a file outside the project. pi would read it on your Mac; remove the link first.`;
    } catch { /* dangling link: nothing to read */ }
  }
  const settings = path.join(project, '.pi', 'settings.json');
  let text;
  try { text = fs.readFileSync(settings, 'utf8'); } catch { return null; }
  if (/sessionDir|\\u/.test(text)) return `${settings} sets where pi writes sessions. Remove "sessionDir" from it first.`;
  return null;
}
