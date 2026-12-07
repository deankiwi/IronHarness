// Looking things up in earlier conversations about this project, a little at a time, so that a small
// model isn't buried: list them, search them for a few short lines, then open just the part that
// matters. Only what you and the agent said is returned, never tool output. pi's session files stay
// on your Mac; the sandbox can't see them.
import fs from 'node:fs';
import path from 'node:path';

const LIMIT = 2400;       // the most one answer may add to the conversation (roughly 600 tokens)
const SESSIONS = 8, HITS = 6, MESSAGES = 6;
const NEWEST_FILES = 200;

const clip = (s, n) => s.length > n ? `${s.slice(0, n - 1)}…` : s;
const flat = s => s.replace(/\s+/g, ' ').trim();

function said(entry) {
  const m = entry.type === 'message' && entry.message;
  if (!m || (m.role !== 'user' && m.role !== 'assistant')) return null;
  const text = typeof m.content === 'string' ? m.content : (m.content || []).filter(p => p.type === 'text').map(p => p.text).join(' ');
  return flat(text) ? { who: m.role === 'user' ? 'user' : 'agent', text: flat(text) } : null;
}

/** This project's conversations in `dir`, newest first, without the one with id `current`. */
export function conversations(dir, { project, current } = {}) {
  let files = [];
  try { files = fs.readdirSync(dir).filter(n => n.endsWith('.jsonl')).sort().reverse().slice(0, NEWEST_FILES); } catch { return []; }
  const out = [];
  for (const name of files) {
    let lines;
    try { lines = fs.readFileSync(path.join(dir, name), 'utf8').split('\n'); } catch { continue; }
    const entries = lines.flatMap(l => { try { return [JSON.parse(l)]; } catch { return []; } });
    const head = entries.find(e => e.type === 'session');
    // A shared session folder can hold other projects' conversations; those aren't this agent's to read.
    if (!head || head.cwd !== project || head.id === current) continue;
    const messages = entries.map(said).filter(Boolean);
    if (messages.length) out.push({ id: String(head.id).slice(-6), date: String(head.timestamp || '').slice(0, 10), messages });
  }
  return out;
}

// A few words either side of the first match, so the line is worth reading.
function snippet(text, words) {
  const low = text.toLowerCase();
  const at = Math.min(...words.map(w => low.indexOf(w)).filter(i => i >= 0));
  const from = Math.max(0, at - 80);
  return (from ? '…' : '') + clip(text.slice(from), 220);
}

function fit(lines, more) {
  let out = '';
  for (const line of lines) {
    if (out.length + line.length > LIMIT) return `${out}(more not shown; ${more})`;
    out += line + '\n';
  }
  return out.trimEnd();
}

/** The answer to one lookup. */
export function lookUp(all, { query, session, from } = {}) {
  if (!all.length) return 'There are no earlier conversations about this project.';
  // Words and a conversation together: search inside that one.
  const words = String(query || '').toLowerCase().split(/\s+/).filter(w => w.length > 1);

  if (session && !(words.length && from === undefined)) {
    const found = all.find(c => c.id === String(session));
    if (!found) return `No conversation "${session}". Call history with no arguments to list them.`;
    const start = Math.max(0, Math.min(Number(from) || 0, found.messages.length - 1));
    const part = found.messages.slice(start, start + MESSAGES);
    const next = start + part.length < found.messages.length ? `\n(${found.messages.length - start - part.length} more messages: use from=${start + part.length})` : '';
    return fit(part.map((m, i) => `#${start + i} ${m.who}: ${clip(m.text, 380)}`), 'use a later "from"') + next;
  }

  if (!words.length) {
    return fit([`${all.length} earlier conversation${all.length > 1 ? 's' : ''}, newest first:`,
      ...all.slice(0, SESSIONS).map(c => `${c.id}  ${c.date}  ${c.messages.length} messages  "${clip(c.messages[0].text, 90)}"`)], 'search with a query');
  }

  const within = session ? all.filter(c => c.id === String(session)) : all;
  const hits = [];
  within.forEach((c, age) => c.messages.forEach((m, i) => {
    const low = m.text.toLowerCase();
    const score = words.filter(w => low.includes(w)).length;
    if (score) hits.push({ c, i, m, score, age });
  }));
  if (!hits.length) return `Nothing said earlier mentions "${clip(flat(String(query)), 80)}". Try other words.`;
  hits.sort((a, b) => b.score - a.score || a.age - b.age || b.i - a.i);
  return fit([`${hits.length} matching message${hits.length > 1 ? 's' : ''}, best first. If a line already answers, stop looking; otherwise open it with session and from.`,
    ...hits.slice(0, HITS).map(h => `[session ${h.c.id} from ${h.i}] ${h.c.date} ${h.m.who}: ${snippet(h.m.text, words)}`)], 'search with more specific words');
}
