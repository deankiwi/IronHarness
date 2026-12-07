// A scripted OpenAI-compatible model for tests. Say `/tool <name> <json>` (one per line) and it
// calls that tool; it then repeats the results back. `/system` prints the system prompt.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const clip = s => s.length > 900 ? `${s.slice(0, 600)} … ${s.slice(-300)}` : s;
const text = c => typeof c === 'string' ? c : Array.isArray(c) ? c.map(p => p?.text || '').join('') : '';

export function respond(body) {
  const msgs = body.messages || [];
  const last = msgs.at(-1);
  if (last?.role === 'tool') {
    const results = [];
    for (let i = msgs.length - 1; i >= 0 && msgs[i].role === 'tool'; i--) results.unshift(clip(text(msgs[i].content)));
    return { content: results.map(r => `RESULT ${r}`).join('\n'), calls: [] };
  }
  const said = text(msgs.findLast(m => m.role === 'user')?.content).trim();
  const calls = [...said.matchAll(/^\/tool\s+(\S+)\s*(.*)$/gm)].map((m, i) =>
    ({ index: i, id: `call_${Date.now()}_${i}`, type: 'function', function: { name: m[1], arguments: m[2] || '{}' } }));
  if (calls.length) return { content: '', calls };
  if (said.startsWith('/system')) return { content: msgs.filter(m => m.role === 'system').map(m => text(m.content)).join('\n'), calls: [] };
  if (said.startsWith('/tools')) return { content: `TOOLS ${(body.tools || []).map(t => t.function.name).join(',')}`, calls: [] };
  return { content: 'mock reply', calls: [] };
}

export async function startMockModel() {
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', c => { raw += c; });
    req.on('end', () => {
      const out = respond(JSON.parse(raw || '{}'));
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const send = (delta, finish = null) => res.write(`data: ${JSON.stringify({ id: 'm', object: 'chat.completion.chunk', model: 'mock', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
      send({ role: 'assistant', content: out.content });
      if (out.calls.length) send({ tool_calls: out.calls });
      send({}, out.calls.length ? 'tool_calls' : 'stop');
      res.end('data: [DONE]\n\n');
    });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  return server;
}

/** A throwaway pi config directory whose only model is the mock on `port`. */
export function mockPiDir(port, dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ih-pi-'))) {
  fs.writeFileSync(path.join(dir, 'models.json'), JSON.stringify({ providers: { mock: {
    baseUrl: `http://127.0.0.1:${port}/v1`, api: 'openai-completions', apiKey: 'x', compat: { supportsDeveloperRole: false },
    models: [{ id: 'mock', contextWindow: 100000, maxTokens: 4000 }] } } }));
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ defaultProvider: 'mock', defaultModel: 'mock', quietStartup: false }));
  return dir;
}

if (process.argv[1]?.endsWith('mock-model.js')) {
  const server = await startMockModel();
  console.log(`PI_CODING_AGENT_DIR=${mockPiDir(server.address().port, process.argv[2])}`);
}
