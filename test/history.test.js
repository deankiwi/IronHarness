import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { conversations, lookUp } from '../src/history.js';

function session(dir, name, id, cwd, messages) {
  const lines = [{ type: 'session', id, cwd, timestamp: '2026-12-01T10:00:00Z' },
    ...messages.map(([role, text]) => ({ type: 'message', message: { role, content: [{ type: 'text', text }] } }))];
  fs.writeFileSync(path.join(dir, name), lines.map(l => JSON.stringify(l)).join('\n') + '\nnot json\n');
}

test('earlier conversations: this project only, a little at a time, no tool output', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ih-history-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const long = 'filler '.repeat(500);
  session(dir, '1.jsonl', 'aaaa111111', '/p', [['user', 'How do we deploy?'], ['toolResult', 'SECRET-OUTPUT deploy'], ['assistant', `${long} deploy with make ship ${long}`],
    ...Array.from({ length: 40 }, (_, i) => ['user', `deploy note ${i} ${long}`])]);
  session(dir, '2.jsonl', 'bbbb222222', '/other', [['user', 'deploy the OTHER-PROJECT']]);
  session(dir, '3.jsonl', 'cccc333333', '/p', [['user', 'the current one, deploy']]);
  const all = conversations(dir, { project: '/p', current: 'cccc333333' });
  assert.deepEqual(all.map(c => c.id), ['111111']);
  const answers = [lookUp(all), lookUp(all, { query: 'deploy ship' }), lookUp(all, { session: '111111' }), lookUp(all, { session: '111111', from: 2 })];
  for (const a of answers) {
    assert.ok(a.length < 2700, `${a.length}`);
    assert.doesNotMatch(a, /SECRET-OUTPUT|OTHER-PROJECT|current one/);
  }
  assert.match(answers[1].split('\n')[1], /from 1\].*make ship/, 'the best match comes first, around the words');
  assert.match(answers[2], /more messages: use from=\d+/);
  assert.match(lookUp(all, { query: 'make ship', session: '111111' }), /from 1\]/, 'words and a conversation search inside it');
  assert.match(lookUp(all, { query: 'zebra' }), /Nothing said earlier/);
  assert.match(lookUp([], {}), /no earlier conversations/);
  assert.match(lookUp(all, { session: '../x' }), /No conversation/);
});
