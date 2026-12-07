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
