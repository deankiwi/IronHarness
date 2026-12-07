import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { cagePaths, createStore } from '../src/core/store.js';
import { create as createModel } from '../src/model/index.js';

let home, paths, model;

function post(body) {
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath: paths.modelSock, path: '/v1/chat/completions', method: 'POST',
      headers: { 'content-type': 'application/json' } }, res => {
      let b = ''; res.on('data', c => b += c);
      res.on('end', () => resolve({ status: res.statusCode, type: res.headers['content-type'], body: b }));
    });
    req.on('error', reject);
    req.end(JSON.stringify(body));
  });
}

// Reassemble an OpenAI SSE stream the way a client would.
function assemble(sse) {
  let content = '', finish = null; const calls = [];
  for (const line of sse.split('\n')) {
    if (!line.startsWith('data: ') || line === 'data: [DONE]') continue;
    const ch = JSON.parse(line.slice(6));
    for (const c of ch.choices) {
      if (c.delta.content) content += c.delta.content;
      for (const tc of c.delta.tool_calls || []) {
        calls[tc.index] ||= { id: '', name: '', arguments: '' };
        if (tc.id) calls[tc.index].id = tc.id;
        if (tc.function?.name) calls[tc.index].name += tc.function.name;
        if (tc.function?.arguments) calls[tc.index].arguments += tc.function.arguments;
      }
      if (c.finish_reason) finish = c.finish_reason;
    }
  }
  return { content, calls, finish, done: sse.trimEnd().endsWith('data: [DONE]') };
}

const tools = ['bash', 'read', 'mcp__cage__demo__echo'].map(name => ({ type: 'function', function: { name, parameters: {} } }));

before(async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-cage-model-'));
  paths = cagePaths(home);
  model = createModel({ store: createStore(paths), paths });
  await model.start();
});
after(async () => { await model.stop(); fs.rmSync(home, { recursive: true, force: true }); });

test('lists the fake model', async () => {
  const r = await new Promise(ok => http.get({ socketPath: paths.modelSock, path: '/v1/models' }, res => {
    let b = ''; res.on('data', c => b += c); res.on('end', () => ok(JSON.parse(b)));
  }));
  assert.equal(r.data[0].id, 'cage-mock');
});

test('default reply echoes and acknowledges (streaming)', async () => {
  const r = await post({ model: 'cage-mock', stream: true, messages: [{ role: 'user', content: 'hello there' }] });
  assert.match(r.type, /event-stream/);
  const a = assemble(r.body);
  assert.match(a.content, /cage-mock/);
  assert.match(a.content, /hello there/);
  assert.equal(a.finish, 'stop');
  assert.ok(a.done);
});

test('/tool bash emits a streamed tool call', async () => {
  const cmd = '/tool bash {"command":"curl -sI https://github.com"}';
  const a = assemble((await post({ stream: true, tools, messages: [{ role: 'user', content: [{ type: 'text', text: cmd }] }] })).body);
  assert.equal(a.finish, 'tool_calls');
  assert.equal(a.calls.length, 1);
  assert.equal(a.calls[0].name, 'bash');
  assert.deepEqual(JSON.parse(a.calls[0].arguments), { command: 'curl -sI https://github.com' });
});

test('/tool mcp__demo__echo resolves to the gateway-prefixed name, then summarises', async () => {
  const msgs = [{ role: 'user', content: '/tool mcp__demo__echo {"text":"hi"}' }];
  const a = assemble((await post({ stream: true, tools, messages: msgs })).body);
  assert.equal(a.calls[0].name, 'mcp__cage__demo__echo');
  msgs.push({ role: 'assistant', content: null, tool_calls: [{ id: a.calls[0].id, type: 'function', function: { name: a.calls[0].name, arguments: a.calls[0].arguments } }] });
  msgs.push({ role: 'tool', tool_call_id: a.calls[0].id, content: 'echo: hi' });
  const b = assemble((await post({ stream: true, tools, messages: msgs })).body);
  assert.equal(b.finish, 'stop');
  assert.match(b.content, /mcp__cage__demo__echo: echo: hi/);
});

test('non-streaming and script file rules', async () => {
  fs.writeFileSync(path.join(home, 'model-script.json'), JSON.stringify([
    { match: '^check github', tool: { name: 'bash', arguments: { command: 'curl -sI https://github.com' } } },
    { match: '^ping', reply: 'pong' },
  ]));
  const r = JSON.parse((await post({ tools, messages: [{ role: 'user', content: 'check github please' }] })).body);
  assert.equal(r.model, 'cage-mock');
  assert.equal(r.choices[0].finish_reason, 'tool_calls');
  assert.equal(r.choices[0].message.tool_calls[0].function.name, 'bash');
  const p = JSON.parse((await post({ messages: [{ role: 'user', content: 'ping' }] })).body);
  assert.equal(p.choices[0].message.content, 'pong');
});
