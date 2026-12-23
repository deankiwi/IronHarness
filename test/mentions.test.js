import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { listening, mentionedPaths, mentionedSites } from '../src/mentions.js';

const home = '/Users/sam', cwd = '/Users/sam/work/mocks';
const disk = new Set(['/Users/sam', '/Users/sam/work', '/Users/sam/work/api', '/Users/sam/work/api/spec.yaml', '/Users/sam/My Notes', '/Users/sam/My Notes/a b.md', '/Volumes/usb']);
const look = text => mentionedPaths(text, { cwd, home, exists: p => disk.has(p) });

test('paths are found however they are written', () => {
  for (const text of ['use /Users/sam/work/api/spec.yaml please', 'see `~/work/api/spec.yaml`.', '(~/work/api/spec.yaml)', 'the spec, ../api/spec.yaml, is here',
    '@~/work/api/spec.yaml', 'file:///Users/sam/work/api/spec.yaml', 'at ~/work/api/spec.yaml:12:3', 'is it ~/work/api/spec.yaml?'])
    assert.deepEqual(look(text), { found: ['/Users/sam/work/api/spec.yaml'], missing: [] }, text);
  for (const text of ['read ~/My Notes/a b.md and sum it up', 'read ~/My\\ Notes/a\\ b.md', 'read "~/My Notes/a b.md"'])
    assert.deepEqual(look(text).found, ['/Users/sam/My Notes/a b.md'], text);
  assert.deepEqual(look('~/work/api and /Volumes/usb').found, ['/Users/sam/work/api', '/Volumes/usb']);
});

test('a path that is not there is reported only if it is yours', () => {
  assert.deepEqual(look('see ~/work/apii/spec.yaml.'), { found: [], missing: ['/Users/sam/work/apii/spec.yaml'] });
  assert.deepEqual(look('error at /Users/someone/x.js'), { found: [], missing: [] });
  assert.deepEqual(look('like ~/work/*.yaml, /api/v1/users, and/or, https://x.dev/Users/sam/q, ~/.../x'), { found: [], missing: [] });
});

test('sites and localhost ports', () => {
  assert.deepEqual(mentionedSites('see https://docs.example.com/a?b=c). and http://localhost:8000/x, localhost:8000 or 127.0.0.1:5432; not example.com'),
    [{ host: 'docs.example.com', port: 443 }, { host: 'localhost', port: 8000 }, { host: '127.0.0.1', port: 5432 }]);
  assert.deepEqual(mentionedSites('[docs](https://a.dev/x) https://user:pw@b.dev https://a.dev/y'), [{ host: 'a.dev', port: 443 }, { host: 'b.dev', port: 443 }]);
  assert.deepEqual(mentionedSites('http:// and https://%%'), []);
});

test('knows whether a port on the Mac is in use', async () => {
  const s = net.createServer().listen(0, '127.0.0.1');
  await new Promise(r => s.once('listening', r));
  const { port } = s.address();
  assert.equal(await listening(port), true);
  await new Promise(r => s.close(r));
  assert.equal(await listening(port), false);
});
