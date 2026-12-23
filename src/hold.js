// A question about the network stops the agent, not just the connection. Programs give up waiting
// long before you've read the question, so a command's result is held back until you've answered,
// and then says what you decided.

const name = ({ host, port, mac }) => mac ? `port ${port} on the user's computer` : `${host}${port === 443 || port === 80 ? '' : ':' + port}`;

const OUTCOMES = {
  allowed: q => `The user allowed ${name(q)}. If this command already got what it needed from it, carry on. If that part failed or timed out, it was only waiting for the answer: run it again.` +
    (q.mac ? ` (Reach it at localhost:${q.port} once "ih-forward ${q.port}" has run.)` : ''),
  'user-deny': q => `The user did not allow ${name(q)}. This is a deliberate boundary: do not retry or work around it.`,
  'pending-timeout': q => `The user has not answered about ${name(q)}, so it was not allowed. Stop and ask them.`,
};

// "Connection refused" on localhost, as curl, psql, node, redis-cli and friends print it.
const REFUSED_AT = [
  /ECONNREFUSED (?:127\.0\.0\.1|::1|\[::1\]|localhost):(\d+)/,
  /(?:localhost|127\.0\.0\.1|::1)"?\)?,? port (\d+)[^\n]*?(?:Connection refused|Couldn't connect|failed to connect)/i,
  /(?:localhost|127\.0\.0\.1|\[::1\]):(\d+)[^\n]*?(?:Connection refused|Couldn't connect|refused)/i,
];

/**
 * A hint for when a command found nothing on localhost:<port>: the service may be on the user's
 * computer, which only ih-forward makes reachable. Null if there is nothing to say.
 */
export function refusedHint(output, forwarded = []) {
  const ports = new Set();
  for (const re of REFUSED_AT) for (const m of String(output).matchAll(new RegExp(re, 'g' + re.flags.replace('g', '')))) ports.add(Number(m[1]));
  const missing = [...ports].filter(p => p > 0 && p < 65536 && !forwarded.includes(p));
  if (!missing.length) return null;
  return missing.map(p => `Nothing is listening on localhost:${p} inside this sandbox. If that service runs on the user's computer (a port a Docker container publishes, say), run "ih-forward ${p}" once and try again.`).join('\n[IronHarness] ');
}

/** A hint for when a command named places on the Mac that aren't shared (see unseenPaths). Null if none. */
export function unseenHint({ hidden, partial }) {
  const lines = [];
  if (hidden.length) lines.push(`Not shared with this sandbox: ${hidden.slice(0, 3).join(', ')}${hidden.length > 3 ? ` and ${hidden.length - 3} more` : ''}. ` +
    'It looks missing here even if it exists on the user\'s Mac, so do not conclude that it is missing. Call the read tool on the file, or request_access on the folder, now: ' +
    'that checks the Mac itself and asks the user. Do not ask them in chat first.');
  if (partial.length) lines.push(`${partial.slice(0, 3).join(', ')} shows only the parts shared with this sandbox. The user's Mac may have more there, ` +
    'so ls and find cannot tell you that something does not exist. For a path you know, call read or request_access on it.');
  return lines.length ? lines.join('\n[IronHarness] ') : null;
}

/**
 * Run one command; don't return until every network question open by the end of it is answered.
 * `proxy` emits 'pending' and 'resolved' and has listPending().
 */
export async function holdForAnswers(proxy, run, { signal, onData } = {}) {
  const asked = new Map(proxy.listPending().map(q => [q.id, q]));
  const answers = new Map();
  const onPending = q => asked.set(q.id, q);
  const onResolved = r => { if (asked.has(r.id)) answers.set(r.id, r.decision); };
  proxy.on('pending', onPending);
  proxy.on('resolved', onResolved);
  try {
    return await run();
  } finally {
    // Interrupting (esc) never waits.
    while (!signal?.aborted && proxy.listPending().length) {
      await new Promise(resume => {
        const done = () => { proxy.off('resolved', done); signal?.removeEventListener('abort', done); resume(); };
        proxy.on('resolved', done);
        signal?.addEventListener('abort', done);
      });
    }
    proxy.off('pending', onPending);
    proxy.off('resolved', onResolved);
    const notes = [...answers].map(([id, decision]) => OUTCOMES[decision]?.(asked.get(id))).filter(Boolean);
    if (notes.length && !signal?.aborted) onData?.(Buffer.from(`\n[IronHarness] ${notes.join('\n[IronHarness] ')}\n`));
  }
}
