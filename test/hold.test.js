import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { holdForAnswers } from '../src/hold.js';

function fakeProxy() {
  const proxy = new EventEmitter(), open = new Map();
  proxy.listPending = () => [...open.values()];
  proxy.ask = q => { open.set(q.id, q); proxy.emit('pending', q); };
  proxy.answer = (id, decision) => { open.delete(id); proxy.emit('resolved', { id, decision }); };
  return proxy;
}
const wait = ms => new Promise(r => setTimeout(r, ms));
const db = { id: 'a', host: 'host.docker.internal', port: 5432, mac: true };

function run(proxy, command, opts = {}) {
  const state = { done: false, out: '' };
  state.result = holdForAnswers(proxy, command, { ...opts, onData: d => { state.out += d; } }).finally(() => { state.done = true; });
  return state;
}

test('a command that gave up is held until you answer, then told what you said', async () => {
  const proxy = fakeProxy();
  const r = run(proxy, async () => { proxy.ask(db); return { exitCode: 1 }; });
  await wait(50);
  assert.equal(r.done, false);
  proxy.answer('a', 'allowed');
  assert.deepEqual(await r.result, { exitCode: 1 });
  assert.match(r.out, /allowed port 5432.*run it again.*localhost:5432/);
  assert.equal(proxy.listenerCount('pending') + proxy.listenerCount('resolved'), 0);
});

test('several questions are all waited for, and a refusal says not to retry', async () => {
  const proxy = fakeProxy();
  const r = run(proxy, async () => { proxy.ask(db); proxy.ask({ id: 'b', host: 'pypi.org', port: 443 }); throw new Error('timeout:5'); });
  const failed = assert.rejects(r.result, /timeout:5/);
  proxy.answer('a', 'allowed');
  await wait(30);
  assert.equal(r.done, false);
  proxy.answer('b', 'user-deny');
  await failed;
  assert.match(r.out, /did not allow pypi\.org\. .*do not retry/);
});

test('nothing is added when nothing was asked, and interrupting does not wait', async () => {
  const proxy = fakeProxy();
  const quiet = run(proxy, async () => ({ exitCode: 0 }));
  await quiet.result;
  assert.equal(quiet.out, '');
  const stop = new AbortController();
  const r = run(proxy, async () => { proxy.ask(db); return { exitCode: 0 }; }, { signal: stop.signal });
  await wait(30);
  stop.abort();
  await r.result;
  assert.equal(r.out, '');
});

test('connection refused on a localhost port that is not forwarded gets an ih-forward hint', async () => {
  const { refusedHint } = await import('../src/hold.js');
  const psql = 'psql: error: connection to server at "127.0.0.1", port 32792 failed: Connection refused\n\tIs the server running on that host';
  assert.match(refusedHint(psql), /localhost:32792[\s\S]*ih-forward 32792/);
  assert.match(refusedHint('psql: error: connection to server at "localhost" (::1), port 5432 failed: Connection refused'), /ih-forward 5432/);
  assert.match(refusedHint("curl: (7) Failed to connect to localhost port 3000 after 0 ms: Couldn't connect to server"), /ih-forward 3000/);
  assert.match(refusedHint('Error: connect ECONNREFUSED 127.0.0.1:6379'), /ih-forward 6379/);
  assert.equal(refusedHint(psql, [32792]), null, 'already forwarded: the service itself is down');
  assert.equal(refusedHint('all good'), null);
  assert.equal(refusedHint('connect ECONNREFUSED 10.0.0.5:5432'), null, 'not localhost');
});

test('paths on the Mac that are not shared are noticed in a command', async () => {
  const { unseenPaths } = await import('../src/paths.js');
  const { unseenHint } = await import('../src/hold.js');
  const cwd = '/Users/sam/work/mocks', home = '/Users/sam';
  const look = (command, failed) => unseenPaths(command, { mounts: [cwd, '/Users/sam/notes'], cwd, home, failed });
  const none = { hidden: [], partial: [] };
  assert.deepEqual(look("cat '/Users/sam/work/api/my spec.yaml'").hidden, ['/Users/sam/work/api/my spec.yaml']);
  assert.deepEqual(look('cat /Users/sam/work/my\\ spec.yaml 2>/dev/null; ls "/Users/sam/x"').hidden, ['/Users/sam/work/my spec.yaml', '/Users/sam/x']);
  assert.deepEqual(look('find /Users/sam/work -name "*.yaml"'), { hidden: [], partial: ['/Users/sam/work'] });
  assert.deepEqual(look('ls /Users/sam/other/*.md').hidden, ['/Users/sam/other']);
  assert.deepEqual(look('ls ../api ~/docs', true).hidden, ['/Users/sam/work/api', '/Users/sam/docs']);
  assert.deepEqual(look('ls ../api ~/docs'), none, 'fine inside the sandbox unless something failed');
  assert.deepEqual(look(`cat ${cwd}/a /Users/sam/notes/b /tmp/x /etc/hosts; curl https://x.dev/Users/sam/y /api/v1`), none);
  assert.deepEqual(look('cat > a.md <<EOF\nsee /Users/sam/secret\nEOF\nls'), none, 'text being written is not a path in use');
  assert.equal(unseenHint(none), null);
  assert.match(unseenHint(look('cat /Users/sam/z')), /do not conclude that it is missing[\s\S]*request_access/);
  assert.match(unseenHint(look('ls /Users/sam/work')), /only the parts shared/);
});
