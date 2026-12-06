#!/usr/bin/env node
// Tiny stdio MCP server for demos and tests. Tools: echo, time, write_note.
// Notes are kept in memory and, if $DEMO_NOTES_FILE is set, appended there.
import fs from 'node:fs';
import readline from 'node:readline';

const notes = [];
const tools = [
  { name: 'echo', description: 'Echo text back.',
    inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } },
  { name: 'time', description: 'Current time on the host (ISO 8601).',
    inputSchema: { type: 'object', properties: {} } },
  { name: 'write_note', description: 'Save a short note on the host.',
    inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } },
];

const send = msg => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
const ok = text => ({ content: [{ type: 'text', text }] });

function callTool(name, args = {}) {
  if (name === 'echo') return ok(`echo: ${args.text ?? ''}`);
  if (name === 'time') return ok(new Date().toISOString());
  if (name === 'write_note') {
    const text = String(args.text ?? '');
    notes.push(text);
    if (process.env.DEMO_NOTES_FILE) fs.appendFileSync(process.env.DEMO_NOTES_FILE, text + '\n');
    return ok(`saved note #${notes.length}`);
  }
  return null;
}

readline.createInterface({ input: process.stdin }).on('line', line => {
  let m; try { m = JSON.parse(line); } catch { return; }
  if (m.id === undefined || m.method === undefined) return; // notifications / responses
  const p = m.params || {};
  switch (m.method) {
    case 'initialize':
      return send({ id: m.id, result: { protocolVersion: p.protocolVersion || '2025-06-18',
        capabilities: { tools: {} }, serverInfo: { name: 'demo', version: '0.1.0' } } });
    case 'ping': return send({ id: m.id, result: {} });
    case 'tools/list': return send({ id: m.id, result: { tools } });
    case 'tools/call': {
      const r = callTool(p.name, p.arguments);
      return r ? send({ id: m.id, result: r }) : send({ id: m.id, error: { code: -32602, message: `Unknown tool: ${p.name}` } });
    }
    default: return send({ id: m.id, error: { code: -32601, message: `Method not found: ${m.method}` } });
  }
});
process.stdin.on('end', () => process.exit(0));
