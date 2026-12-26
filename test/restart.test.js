import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

test('nothing new is mounted while the old container may still be running', async t => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ih-restart-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // A stand-in for docker that can't remove containers while the file "stuck" exists.
  const fake = path.join(dir, 'docker'), stuck = path.join(dir, 'stuck'), log = path.join(dir, 'log');
  fs.writeFileSync(fake, `#!/bin/sh
echo "$1" >> '${log}'
case "$1" in
  run) echo ready; exec cat >/dev/null;;
  rm) [ ! -e '${stuck}' ];;
  ps) echo abc123;;
  network) echo true;;
esac
`, { mode: 0o755 });
  process.env.IRONHARNESS_DOCKER = fake;
  const { createSandbox } = await import('../src/sandbox.js');
  const project = path.join(dir, 'project'), extra = path.join(dir, 'extra');
  for (const d of [project, extra]) fs.mkdirSync(d);
  const runs = () => fs.readFileSync(log, 'utf8').split('\n').filter(l => l === 'run').length;
  const sandbox = createSandbox({ toolsDir: dir });
  t.after(() => sandbox.stop());
  sandbox.share(project, 'rw');
  await sandbox.start({ port: 1, token: 'x' });
  const before = runs();
  fs.writeFileSync(stuck, '');
  sandbox.share(extra, 'ro');
  await assert.rejects(sandbox.run(['true']));
  await assert.rejects(sandbox.run(['true']), 'and it stays that way');
  assert.equal(runs(), before);
  fs.rmSync(stuck);
  await sandbox.run(['true']);
  assert.equal(runs(), before + 1);
});
