import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { suggest, piCompletions, word, DIRS } from '../src/complete.js';

const IH = fileURLToPath(new URL('../bin/ironharness.js', import.meta.url));
const spec = {
  net: word('internet', { off: word('none'), open: word('all') }),
  allow: word('a site', { '*': word('', { always: word('saved') }) }),
  kube: word('k8s', async () => ({ work: word('context') })),
  install: word('folder', { [DIRS]: word('') }),
};

test('suggestions follow the words typed so far', async () => {
  assert.deepEqual((await suggest(spec, ['n'])).map(i => i.value), ['net']);
  assert.deepEqual((await suggest(spec, ['net', ''])).map(i => i.value), ['off', 'open']);
  assert.deepEqual((await suggest(spec, ['allow', 'github.com', ''])).map(i => i.value), ['always']);
  assert.deepEqual((await suggest(spec, ['kube', 'w'])).map(i => i.value), ['work']);
  assert.deepEqual(await suggest(spec, ['nope', '']), []);
});

test('inside ih, a completion replaces the whole argument text', async () => {
  assert.deepEqual(await piCompletions(spec, 'net o'), [{ value: 'net off ', label: 'off', description: 'none' }, { value: 'net open ', label: 'open', description: 'all' }]);
  assert.equal(await piCompletions(spec, 'install '), null, 'folders are left to pi');
});

test('the shell asks ih what comes next', t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ih-complete-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.writeFileSync(path.join(home, 'policy.json'), JSON.stringify({ mcp: { gitlab: { mode: 'ask', tools: [] } } }));
  const ask = (...words) => execFileSync(process.execPath, [IH, '__complete', ...words], { env: { ...process.env, IRONHARNESS_HOME: home } }).toString();
  assert.match(ask(''), /^mcp\tMCP servers$/m);
  assert.match(ask(''), /^:dirs$/m);
  assert.match(ask('--net', ''), /^locked\t/m);
  assert.match(ask('mcp', 'update', ''), /^gitlab\tgitlab: asks you before every call/m);
  assert.match(ask('--net', 'off', '--m'), /^--mac\t/m);
  assert.doesNotMatch(ask('--net', 'off', ''), /^mcp\t/m, 'commands come first or not at all');
  for (const shell of ['zsh', 'bash']) {
    const script = execFileSync(process.execPath, [IH, 'completion', shell]).toString();
    assert.match(script, /ih __complete/);
    try { execFileSync(shell, ['-n'], { input: script }); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  }
});
