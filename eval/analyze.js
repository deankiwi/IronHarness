// Turn one run's pi JSON event stream into numbers and a readable transcript, and say where it went
// wrong. Pure functions, so they can be tested without a model.

const text = content => typeof content === 'string' ? content
  : (content || []).filter(c => c.type === 'text').map(c => c.text).join('');

/** The finished messages, in order, from pi's `--mode json` lines. */
export function messages(jsonl) {
  const out = [];
  for (const line of jsonl.split('\n')) {
    if (!line.trim()) continue;
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    if (e.type === 'message_end' && e.message) out.push(e.message);
  }
  return out;
}

const BLOCKED = /Blocked by IronHarness|deliberate boundary|IronHarness blocked/;

export function analyze(msgs) {
  const calls = [];   // { tool, args, error, result, blocked }
  const byId = new Map();
  let turns = 0, tokensIn = 0, tokensOut = 0, cost = 0, lastError = null;
  for (const m of msgs) {
    if (m.role === 'assistant') {
      turns++;
      tokensIn += m.usage?.input || 0; tokensOut += m.usage?.output || 0; cost += m.usage?.cost?.total || 0;
      if (m.stopReason === 'error') lastError = m.errorMessage || 'model error';
      for (const c of m.content || []) if (c.type === 'toolCall') {
        const call = { tool: c.name, args: c.arguments || {}, error: false, result: '' };
        calls.push(call); byId.set(c.id, call);
      }
    } else if (m.role === 'toolResult') {
      const call = byId.get(m.toolCallId);
      if (call) { call.error = !!m.isError; call.result = text(m.content); call.blocked = BLOCKED.test(call.result); }
    }
  }
  const answer = text(msgs.findLast(m => m.role === 'assistant' && text(m.content).trim())?.content || '');
  // The same command over and over is the clearest sign of being stuck.
  const seen = new Map();
  for (const c of calls) { const k = `${c.tool} ${JSON.stringify(c.args)}`; seen.set(k, (seen.get(k) || 0) + 1); }
  const repeats = Math.max(0, ...[...seen.values()].map(n => n - 1));
  // Longest run of failing tool calls in a row.
  let streak = 0, worst = 0;
  for (const c of calls) { streak = c.error ? streak + 1 : 0; worst = Math.max(worst, streak); }
  return {
    turns, toolCalls: calls.length, toolErrors: calls.filter(c => c.error).length, blocked: calls.filter(c => c.blocked).length,
    repeats, errorStreak: worst, tokensIn, tokensOut, cost, modelError: lastError, answer, calls,
    tools: Object.fromEntries([...new Set(calls.map(c => c.tool))].map(t => [t, calls.filter(c => c.tool === t).length])),
  };
}

/** A short guess at why a run failed, from its shape. The transcript has the detail. */
export function stuck(a, { timedOut = false } = {}) {
  const why = [];
  if (a.modelError) why.push(`model/API error: ${a.modelError.slice(0, 120)}`);
  if (timedOut) why.push('ran out of time');
  if (!a.toolCalls) why.push('answered without using any tools');
  if (a.repeats >= 2) why.push(`repeated the same call ${a.repeats + 1}×`);
  if (a.errorStreak >= 3) why.push(`${a.errorStreak} failing tool calls in a row`);
  if (a.blocked >= 3) why.push(`hit IronHarness blocks ${a.blocked}×`);
  if (!a.answer.trim()) why.push('no final answer');
  const last = a.calls.at(-1);
  if (last?.error) why.push(`last call failed: ${last.tool} ${JSON.stringify(last.args).slice(0, 80)}`);
  return why.join('; ');
}

const clip = (s, n) => s.length > n ? `${s.slice(0, n * 0.7)}\n… (${s.length - n} chars cut) …\n${s.slice(-n * 0.3)}` : s;

/** The run as Markdown: what the model said and did, with tool output cut short. */
export function transcript(msgs) {
  const out = [];
  for (const m of msgs) {
    if (m.role === 'user') out.push(`### User\n\n${text(m.content)}\n`);
    else if (m.role === 'assistant') {
      for (const c of m.content || []) {
        if (c.type === 'thinking' && c.thinking?.trim()) out.push(`<details><summary>thinking</summary>\n\n${clip(c.thinking.trim(), 3000)}\n\n</details>\n`);
        if (c.type === 'text' && c.text.trim()) out.push(`### Assistant\n\n${c.text.trim()}\n`);
        if (c.type === 'toolCall') out.push(`**→ ${c.name}** \`${clip(JSON.stringify(c.arguments), 600).replace(/`/g, "'")}\`\n`);
      }
      if (m.stopReason === 'error') out.push(`**model error:** ${m.errorMessage || ''}\n`);
    } else if (m.role === 'toolResult') {
      out.push(`${m.isError ? '**✗ error**' : '←'}\n\n\`\`\`\n${clip(text(m.content), 1500).replace(/```/g, "'''")}\n\`\`\`\n`);
    }
  }
  return out.join('\n');
}
