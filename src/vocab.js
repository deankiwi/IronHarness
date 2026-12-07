// Words dictation should expect: the project's name, its file names, and names that came up in the
// conversation. Only names are read, never the contents of a file, and anything that looks like a
// secret is left out. Used as whisper's initial prompt, and by the opt-in correction step.
import fs from 'node:fs';
import path from 'node:path';

const SKIP_DIRS = new Set(['node_modules', 'dist', 'build', 'out', 'target', 'vendor', 'venv', '__pycache__', 'coverage', 'Pods']);
const MAX_ENTRIES = 2000;     // how much of a large project is looked at
const MAX_PER_DIR = 200;      // so one huge folder doesn't crowd out the rest
const MAX_DEPTH = 3;
const MAX_TERM = 40;
export const PROMPT_CHARS = 600; // whisper reads about 224 tokens of prompt and silently drops the start

// Keys, tokens and passwords by their usual shapes. Best effort: it can't recognise a password that
// looks like an ordinary word, which is why file contents and command output are never read at all.
const SECRET = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  /\b(sk|pk|rk)[-_][A-Za-z0-9_-]{8,}/g,
  /\b(gh[pousr]_|github_pat_|glpat-|xox[abprs]-|AKIA|ASIA|AIza|npm_|hf_)[A-Za-z0-9_-]{6,}/g,
  /\beyJ[A-Za-z0-9_-]{8,}(\.[A-Za-z0-9_-]+){1,2}/g,
  /\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:[^\s/@]+@\S+/gi,                    // user:password@host
  /[\w.+-]+@[\w-]+\.[\w.-]+/g,                                           // email addresses
  /\bbearer\s+\S{8,}/gi,
  /[\w.-]*(key|token|secret|passw(or)?d|passwd|pwd|credential)s?[\w.-]*["']?\s*([:=]|\bis\b)\s*["']?[^\s"',;]+/gi,
  /\b[0-9a-f]{16,}\b/gi,
  // Long random-looking runs. Ordinary paths and kebab-case names don't have this mix.
  /\b(?=[A-Za-z0-9]*\d)(?=[A-Za-z0-9]*[a-z])(?=[A-Za-z0-9]*[A-Z])[A-Za-z0-9]{20,}\b/g,
  /\b(?=[A-Za-z0-9+/]*\d)(?=[A-Za-z0-9+/]*[a-z])(?=[A-Za-z0-9+/]*[A-Z])[A-Za-z0-9+/]{32,}={0,2}/g,
  /\b(?=(?:[A-Za-z0-9_-]*\d){4})(?=[A-Za-z0-9_-]*[A-Za-z])[A-Za-z0-9_-]{24,}/g,
];

export const redact = text => SECRET.reduce((s, re) => s.replace(re, '[redacted]'), String(text));
const safe = term => term.length >= 2 && term.length <= MAX_TERM && redact(term) === term;

// A folder's entries, at most MAX_PER_DIR of them, without reading a huge folder to the end.
function list(dir) {
  const entries = [];
  try {
    const d = fs.opendirSync(dir);
    try { for (let e; entries.length < MAX_PER_DIR && (e = d.readSync());) entries.push(e); }
    finally { d.closeSync(); }
  } catch { /* unreadable */ }
  return entries.sort((a, b) => a.name < b.name ? -1 : 1);
}

/** The project's name, then file and folder names, nearest the top first. Links are not followed. */
export function projectNames(project) {
  const names = [path.basename(project)];
  let level = [project], seen = 0;
  for (let depth = 0; depth < MAX_DEPTH && level.length && seen < MAX_ENTRIES; depth++) {
    const next = [], found = [];
    for (const dir of level) {
      if (seen >= MAX_ENTRIES) break;
      const here = [];
      for (const e of list(dir)) {
        seen++;
        if (e.name.startsWith('.')) continue;
        if (e.isDirectory()) {
          if (SKIP_DIRS.has(e.name)) continue;
          next.push(path.join(dir, e.name));
        } else if (!e.isFile()) continue;
        here.push(e.name);
      }
      found.push(here);
    }
    // Take turns between folders, so each is represented if only the first few names are used.
    for (let i = 0; found.some(f => i < f.length); i++) for (const f of found) if (i < f.length) names.push(f[i]);
    level = next;
  }
  return [...new Set(names)].filter(safe);
}

// Words that look like names rather than English: camelCase, snake_case, a.dotted.name, kebab-case,
// ACRONYMS, letters with digits, anything in backticks, and capitalised words inside a sentence.
const NAMEISH = /[a-z][A-Z]|[A-Za-z0-9]_[A-Za-z0-9]|[A-Za-z]\.[A-Za-z]{1,5}$|[a-z]-[a-z]|^[A-Z]{2,}[a-z]?$|[A-Za-z]\d|\d[A-Za-z]{2}/;

/** Names from recent messages (oldest first in, most recent last out). */
export function conversationNames(messages) {
  const found = new Map();
  const add = w => { found.delete(w); found.set(w, true); };
  for (const text of messages) {
    const clean = redact(text).replace(/\[redacted\]/g, ' ');
    for (const [, code] of clean.matchAll(/`([^`\n]{2,40})`/g)) if (/^[\w./-]+$/.test(code) && safe(code)) add(code);
    for (const m of clean.matchAll(/[A-Za-z][\w.-]*[A-Za-z0-9]/g)) {
      const w = m[0];
      const midSentence = /[a-z,] $/.test(clean.slice(Math.max(0, m.index - 2), m.index)) && /^[A-Z][a-z]+/.test(w);
      if ((NAMEISH.test(w) || midSentence) && safe(w)) add(w);
    }
  }
  return [...found.keys()];
}

/** Everything worth expecting, the most useful last. */
export function vocabulary({ project, messages = [] }) {
  const files = projectNames(project).slice(0, 60);
  const talked = conversationNames(messages).slice(-40);
  // The project's name and the conversation matter most, so they go at the end.
  const [name, ...rest] = files;
  return [...new Set([...rest.reverse().filter(f => !talked.includes(f)), ...talked, ...(name ? [name] : [])])];
}

/** whisper's initial prompt: as many of the most useful words as fit. */
export function whisperPrompt(terms, limit = PROMPT_CHARS) {
  const keep = [];
  let length = 0;
  for (let i = terms.length - 1; i >= 0; i--) {
    length += terms[i].length + 2;
    if (length > limit) break;
    keep.unshift(terms[i]);
  }
  return keep.length ? `Glossary: ${keep.join(', ')}.` : '';
}

/** The text of the last few things said by you and the agent: never tool calls, results or thinking. */
export function recentMessages(entries, { count = 6, each = 500 } = {}) {
  const out = [];
  for (let i = entries.length - 1; i >= 0 && out.length < count; i--) {
    const m = entries[i]?.type === 'message' ? entries[i].message : null;
    if (!m || (m.role !== 'user' && m.role !== 'assistant')) continue;
    const text = typeof m.content === 'string' ? m.content
      : (m.content || []).filter(p => p?.type === 'text').map(p => p.text).join('\n');
    if (!text.trim()) continue;
    const clean = redact(text);
    out.unshift({ who: m.role === 'user' ? 'user' : 'agent', text: clean.length > each ? clean.slice(-each) : clean });
  }
  return out;
}
