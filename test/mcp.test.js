import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { homePaths } from '../src/home.js';
import { createPolicy } from '../src/policy.js';
import { walk, describe, guessCommand, splitCommand, treeHash, changes, serverEnv, createServers, installFlow, removeServer, changedSources, toContent, toolName, readOnly, showArgs } from '../src/mcp.js';

const DEMO = fileURLToPath(new URL('./helpers/mcp-server.mjs', import.meta.url));

function tmp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ih-mcp-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const write = (dir, files) => { for (const [f, text] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), text); } };
const fakeSecrets = (store = new Map()) => ({ store, get: k => store.get(k) ?? null, set: (k, v) => store.set(k, v), delete: k => store.delete(k) });

/** Answers questions from a script: [pattern, answer] pairs, in order. Records what was asked. */
function scriptedUi(script) {
  const asked = [];
  const next = (kind, title, options) => {
    asked.push({ kind, title, options });
    const i = script.findIndex(([re]) => re.test(title));
    if (i < 0) throw new Error(`unexpected ${kind}: ${title}`);
    const [[, a]] = script.splice(i, 1);
    return typeof a === 'function' ? a(options) : a;
  };
  return { asked, select: async (t, o) => next('select', t, o), input: async t => next('input', t), secret: async t => next('secret', t),
    show: async (t, text) => { asked.push({ kind: 'show', title: t, text }); }, notify: (text, level) => asked.push({ kind: 'notify', text, level }) };
}

test('a server\'s files leave out secrets, dependencies and git, and never follow links', t => {
  const dir = tmp(t);
  write(dir, { 'server.js': 'process.env.GITLAB_TOKEN; process.env["GITLAB_URL"]; process.env.NODE_ENV', '.env': 'GITLAB_TOKEN=glpat-x', '.env.example': 'GITLAB_TOKEN=',
    'node_modules/x/index.js': '', '.git/config': '', 'lib/a.py': 'os.environ.get("JIRA_KEY")' });
  fs.symlinkSync('/etc/passwd', path.join(dir, 'link'));
  const w = walk(dir);
  assert.deepEqual(w.files, ['.env.example', 'lib/a.py', 'server.js']);
  assert.deepEqual(w.links, ['link']);
  assert.deepEqual(describe(dir).env, ['GITLAB_TOKEN', 'GITLAB_URL', 'JIRA_KEY']);
});

test('how a server starts is guessed from its files', t => {
  const a = tmp(t), b = tmp(t), c = tmp(t);
  write(a, { 'package.json': JSON.stringify({ bin: { x: './dist/cli.js' } }), 'dist/cli.js': '' });
  write(b, { 'server.py': '', 'pyproject.toml': '' });
  write(c, { 'README.md': '' });
  assert.deepEqual(guessCommand(a), ['node', 'dist/cli.js']);
  assert.deepEqual(guessCommand(b), ['uv', 'run', 'server.py']);
  assert.equal(guessCommand(c), null);
  assert.deepEqual(splitCommand(`node "my server.js" --x 'a b'`), ['node', 'my server.js', '--x', 'a b']);
});

test('a server starts with only its own secrets and settings, not your shell\'s', () => {
  const secrets = fakeSecrets(new Map([['demo/DEMO_TOKEN', 's3cret']]));
  const { env, headers, missing } = serverEnv('demo', { secrets: ['DEMO_TOKEN', 'OTHER'], env: { URL: 'https://x' }, headers: { Authorization: 'Bearer ${DEMO_TOKEN}' } },
    { secrets, base: { PATH: '/bin', HOME: '/h', AWS_SECRET_ACCESS_KEY: 'no' } });
  assert.deepEqual(env, { PATH: '/bin', NODE_USE_SYSTEM_CA: '1', HOME: '/h', URL: 'https://x', DEMO_TOKEN: 's3cret' });
  assert.equal(headers.Authorization, 'Bearer s3cret');
  assert.deepEqual(missing, ['OTHER']);
});

test('install: you see a snapshot, it runs from its own copy, and the tools you pick are on', async t => {
  const home = tmp(t), src = path.join(tmp(t), 'gitlab-mcp');
  write(src, { 'server.mjs': fs.readFileSync(DEMO, 'utf8') + '\n// reads process.env.DEMO_TOKEN\n', '.env': 'DEMO_TOKEN=dev-token' });
  const paths = homePaths(home), policy = createPolicy(paths), secrets = fakeSecrets();
  const servers = createServers({ root: paths.mcp, config: () => policy.get().mcp, secrets });
  t.after(() => servers.closeAll());
  const ui = scriptedUi([
    [/^Name/, ''], [/^Command/, ''],
    [/^Install gitlab from/, o => o[1]], [/^Install gitlab from/, o => o.at(-1)],
    [/reads DEMO_TOKEN/, o => o[0]], [/reads SHELL_ONLY_SECRET/, 'Leave it unset'], [/^DEMO_TOKEN for gitlab/, 'real-token'],
    [/offers 3 tools/, o => o[1]], [/^When the agent uses/, o => o[0]], [/sensitive\?/, o => o[0]],
  ]);
  const done = await installFlow({ ui, policy, root: paths.mcp, from: src, secrets, connect: async n => (await servers.connect(n)).tools });
  assert.equal(done.name, 'gitlab');
  const cfg = policy.get().mcp.gitlab;
  assert.deepEqual(cfg.command, ['node', 'server.mjs']);
  assert.deepEqual(cfg.tools.sort(), ['search', 'whoami'], 'only the read-only ones');
  assert.deepEqual(cfg.off, ['create_issue']);
  assert.equal(cfg.mode, 'ask');
  assert.equal(cfg.sensitive, true);
  assert.deepEqual(cfg.secrets, ['DEMO_TOKEN']);
  assert.ok(!JSON.stringify(policy.get()).includes('real-token'), 'the secret is not in policy.json');
  assert.ok(ui.asked.find(a => a.kind === 'show').text.includes('===== server.mjs ====='));
  assert.ok(!fs.existsSync(path.join(paths.mcp, 'gitlab/.env')), 'your development .env stays behind');
  // It runs from the copy, with the secret from the (fake) Keychain and nothing from your shell.
  process.env.SHELL_ONLY_SECRET = 'leak';
  t.after(() => { delete process.env.SHELL_ONLY_SECRET; });
  await servers.close('gitlab');
  assert.deepEqual(toContent(await servers.call('gitlab', 'whoami', {})), [{ type: 'text', text: 'token=real-token shell-secret=' }]);

  // Changing the original changes nothing until you review it.
  assert.deepEqual(changedSources(policy.get().mcp), []);
  fs.appendFileSync(path.join(src, 'server.mjs'), '// a change\n');
  assert.deepEqual(changedSources(policy.get().mcp), ['gitlab']);
  const before = fs.readFileSync(path.join(paths.mcp, 'gitlab/server.mjs'), 'utf8');
  const no = scriptedUi([[/^Update gitlab/, 'No']]);
  assert.equal(await installFlow({ ui: no, policy, root: paths.mcp, name: 'gitlab', update: true, secrets, connect: async () => [] }), null);
  assert.equal(fs.readFileSync(path.join(paths.mcp, 'gitlab/server.mjs'), 'utf8'), before);
  const yes = scriptedUi([[/^Update gitlab[\s\S]*Changed: server\.mjs/, o => o[1]], [/^Update gitlab/, o => o.at(-1)]]);
  await installFlow({ ui: yes, policy, root: paths.mcp, name: 'gitlab', update: true, secrets, connect: async n => (await servers.connect(n)).tools });
  assert.match(yes.asked.find(a => a.kind === 'show').text, /\+\/\/ a change/);
  assert.deepEqual(changedSources(policy.get().mcp), []);
  assert.deepEqual(policy.get().mcp.gitlab.tools.sort(), ['search', 'whoami'], 'tools seen before are not asked about again');

  assert.ok(removeServer({ policy, root: paths.mcp, name: 'gitlab', secrets }));
  assert.equal(secrets.store.size, 0);
  assert.ok(!fs.existsSync(path.join(paths.mcp, 'gitlab')));
});

test('a server that fails to start says why', async t => {
  const home = tmp(t);
  const paths = homePaths(home), policy = createPolicy(paths);
  fs.mkdirSync(path.join(paths.mcp, 'broken'), { recursive: true });
  policy.update(p => { p.mcp.broken = { command: ['node', '-e', 'console.error("no token given"); process.exit(3)'], tools: [] }; p.mcp.locked = { command: ['node', 'x'], secrets: ['TOKEN'] }; });
  const servers = createServers({ root: paths.mcp, config: () => policy.get().mcp, secrets: fakeSecrets() });
  await assert.rejects(servers.connect('broken'), /stopped \(exit 3\): no token given/);
  await assert.rejects(servers.connect('locked'), /TOKEN for locked is not in the Keychain/);
});

test('results and questions stay short', () => {
  assert.equal(toolName('git-lab', 'list.mrs'), 'mcp__git_lab__list_mrs');
  assert.equal(readOnly({ annotations: { readOnlyHint: true } }), true);
  assert.equal(readOnly({}), false, 'unannotated tools count as changing things');
  assert.match(toContent({ content: [{ type: 'text', text: 'x'.repeat(50) }] }, 10)[0].text, /^x{10}\n… \(40 more characters cut/);
  assert.equal(showArgs({ a: 'y'.repeat(200), b: { c: 1 } }).split('\n').length, 2);
});

test('changes lists what was added, removed and changed', t => {
  const a = tmp(t), b = tmp(t);
  write(a, { 'x.js': '1', 'gone.js': '' });
  write(b, { 'x.js': '2', 'new.js': '' });
  const c = changes(a, b);
  assert.deepEqual([c.added, c.removed, c.changed], [['new.js'], ['gone.js'], ['x.js']]);
  assert.notEqual(treeHash(a), treeHash(b));
});

test('a hosted server by URL: the token goes in a header, from the Keychain', async t => {
  const http = await import('node:http');
  const seen = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', d => { body += d; });
    req.on('end', () => {
      seen.push(req.headers.authorization);
      if (req.headers.authorization !== 'Bearer pat-123') { res.writeHead(401); return res.end(); }
      const m = JSON.parse(body);
      if (m.id === undefined) { res.writeHead(202); return res.end(); }
      const result = m.method === 'initialize' ? { protocolVersion: m.params.protocolVersion, capabilities: {}, serverInfo: { name: 'h' } }
        : m.method === 'tools/list' ? { tools: [{ name: 'get_page', annotations: { readOnlyHint: true }, inputSchema: { type: 'object' } }] }
        : { content: [{ type: 'text', text: `page ${m.params.arguments.id}` }] };
      res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 's1' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: m.id, result }));
    });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const home = tmp(t), paths = homePaths(home), policy = createPolicy(paths), secrets = fakeSecrets();
  const servers = createServers({ root: paths.mcp, config: () => policy.get().mcp, secrets });
  t.after(() => servers.closeAll());
  const ui = scriptedUi([[/^Name/, 'wiki'], [/^Connect to/, 'Yes'], [/need a token/, 'WIKI_TOKEN'], [/^WIKI_TOKEN for wiki/, 'pat-123'],
    [/offers 1 tool/, o => o[0]], [/^When the agent/, o => o[0]], [/sensitive\?/, o => o[0]]]);
  await installFlow({ ui, policy, root: paths.mcp, url: `http://127.0.0.1:${server.address().port}/mcp`, secrets, connect: async n => (await servers.connect(n)).tools });
  const cfg = policy.get().mcp.wiki;
  assert.deepEqual(cfg.headers, { Authorization: 'Bearer ${WIKI_TOKEN}' }, 'the file holds a placeholder, not the token');
  assert.deepEqual(cfg.tools, ['get_page']);
  assert.deepEqual(toContent(await servers.call('wiki', 'get_page', { id: 7 })), [{ type: 'text', text: 'page 7' }]);
  assert.ok(seen.every(a => a === 'Bearer pat-123'));
  await assert.rejects(installFlow({ ui: scriptedUi([]), policy, root: paths.mcp, url: 'http://example.com/mcp', secrets, connect: async () => [] }), /must use https/);
});
