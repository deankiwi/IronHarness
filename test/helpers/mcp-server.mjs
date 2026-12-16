// A tiny stdio MCP server for tests: `search` only reads, `create_issue` changes things, `whoami`
// says which token and environment it was started with.
import readline from 'node:readline';

const TOOLS = [
  { name: 'search', description: 'Search the issues', annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] } },
  { name: 'create_issue', description: 'Open a new issue', inputSchema: { type: 'object', properties: { title: { type: 'string' } } } },
  { name: 'whoami', description: 'Which token it has', annotations: { readOnlyHint: true }, inputSchema: { type: 'object', properties: {} } },
];
const send = m => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n');
readline.createInterface({ input: process.stdin }).on('line', line => {
  const m = JSON.parse(line);
  if (m.id === undefined) return;
  if (m.method === 'initialize') return send({ id: m.id, result: { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'demo', version: '1' } } });
  if (m.method === 'tools/list') return send({ id: m.id, result: { tools: TOOLS } });
  if (m.method === 'tools/call') {
    const { name, arguments: a } = m.params;
    if (name === 'search') return send({ id: m.id, result: { content: [{ type: 'text', text: `found: SECRET-ISSUE about ${a.query}` }] } });
    if (name === 'create_issue') return send({ id: m.id, result: { content: [{ type: 'text', text: `created ${a.title}` }] } });
    if (name === 'whoami') return send({ id: m.id, result: { content: [{ type: 'text', text: `token=${process.env.DEMO_TOKEN || ''} shell-secret=${process.env.SHELL_ONLY_SECRET || ''}` }] } });
    return send({ id: m.id, error: { code: -32602, message: `no tool ${name}` } });
  }
  send({ id: m.id, error: { code: -32601, message: 'unknown method' } });
});
