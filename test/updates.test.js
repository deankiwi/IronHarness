import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { newer, installedTools, createLatest, findUpdates, summary } from '../src/updates.js';

const put = (root, file, text = '') => { fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true }); fs.writeFileSync(path.join(root, file), text); };

test('newer versions, ignoring pre-releases', () => {
  assert.ok(newer('1.10.0', '1.9.3'));
  assert.ok(!newer('1.8.0', '1.8.0'));
  assert.ok(!newer('2.0.0-beta.1', '1.8.0'));
  assert.ok(!newer(null, '1.0.0'));
});

test('installed tools are found, and links out of the folder are not followed', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ih-up-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const tools = path.join(dir, 'tools');
  put(tools, 'npm/lib/node_modules/cowsay/package.json', '{"version":"1.0.0"}');
  put(tools, 'npm/lib/node_modules/@scope/thing/package.json', '{"version":"2.0.0"}');
  put(tools, 'py/lib/python3.11/site-packages/Some_Tool-1.2.dist-info/REQUESTED');
  put(tools, 'py/lib/python3.11/site-packages/dependency-9.0.dist-info/METADATA');
  put(tools, 'uv/tools/ruff/lib/python3.11/site-packages/ruff-0.1.0.dist-info/METADATA');
  put(dir, 'outside/package.json', '{"version":"1.0.0"}');
  fs.symlinkSync(path.join(dir, 'outside'), path.join(tools, 'npm/lib/node_modules/sneaky'));
  assert.deepEqual(installedTools(tools).map(x => `${x.kind}:${x.name}@${x.version}`).sort(),
    ['npm:@scope/thing@2.0.0', 'npm:cowsay@1.0.0', 'pypi:ruff@0.1.0', 'pypi:some-tool@1.2']);
});

test('what to say, remembered for a day, quiet when there is nothing', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ih-up-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  put(dir, 'tools/npm/lib/node_modules/cowsay/package.json', '{"version":"1.0.0"}');
  let asked = 0, time = Date.parse('2026-12-07');
  const get = async (_kind, name) => { asked++; return name === 'cowsay' ? '1.6.0' : '1.9.0'; };
  const run = piVersion => findUpdates({ latest: createLatest({ cacheFile: path.join(dir, 'c.json'), get, now: () => time }),
    piVersion, projects: { here: path.join(dir, 'tools') }, imageCreated: '2026-10-01T00:00:00Z', now: () => time });
  assert.match(summary(await run('1.8.0')), /pi 1\.9\.0 \(you have 1\.8\.0\), 1 tool .*67 days old/);
  await run('1.8.0');
  assert.equal(asked, 2, 'answered from memory the second time');
  time += 25 * 60 * 60_000;
  await run('1.9.0');
  assert.equal(asked, 4);
  assert.equal(summary({ pi: null, tools: [], imageDays: null }), null);
  const offline = createLatest({ cacheFile: path.join(dir, 'none.json'), get: async () => { throw new Error('offline'); } });
  assert.equal(await offline.of('npm', 'x'), null);
  assert.ok(offline.failed);
});
