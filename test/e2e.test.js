// The real thing: `ih` with real pi and real Docker, driven by a scripted model, no terminal
// (so everything that would need asking must be refused). Skips if Docker or pi is missing.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startMockModel, mockPiDir } from './helpers/mock-model.js';

const IH = fileURLToPath(new URL('../bin/ironharness.js', import.meta.url));
const have = (cmd, args) => { try { execFileSync(cmd, args, { stdio: 'ignore' }); return true; } catch { return false; } };
// A context whose cluster answers (e.g. OrbStack's or kind's), for the Kubernetes test; or false.
const kube = (() => {
  try {
    const name = execFileSync('kubectl', ['config', 'current-context'], { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
    execFileSync('kubectl', ['--context', name, 'get', 'ns', 'default', '--request-timeout=5s'], { stdio: 'ignore' });
    return name;
  } catch { return false; }
})();
const skip = !have('docker', ['info']) ? 'Docker is not running' : !have('pi', ['--version']) ? 'pi is not installed' : false;

test('ih end to end', { skip, timeout: 600_000 }, async t => {
  // Under the home folder: macOS temp folders live in places the sandbox won't mount.
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.homedir(), '.ih-e2e-')));
  const project = path.join(root, 'my project'), outside = path.join(root, 'outside.txt');
  fs.mkdirSync(project);
  fs.writeFileSync(path.join(project, 'a.txt'), 'inside-content\n');
  fs.writeFileSync(outside, 'outside-content\n');
  execFileSync('git', ['init', '-q', project]);
  fs.writeFileSync(path.join(root, 'gitconfig'), '[user]\n\tname = Test\n\temail = test@example.com\n');
  const model = await startMockModel();
  const env = { ...process.env, GIT_CONFIG_GLOBAL: path.join(root, 'gitconfig'), IRONHARNESS_HOME: path.join(root, 'ih'), PI_CODING_AGENT_DIR: mockPiDir(model.address().port, fs.mkdtempSync(path.join(root, 'pi-'))), FAKE_API_KEY: 'sk-should-not-leak' };
  t.after(() => { model.close(); fs.rmSync(root, { recursive: true, force: true }); });

  const ih = (...prompt) => ihWith([], ...prompt);
  const ihWith = (flags, ...prompt) => new Promise((resolve, reject) => {
    const child = execFile(process.execPath, [IH, ...flags, '-p', prompt.join('\n')], { cwd: project, env, timeout: 120_000 },
      (err, stdout, stderr) => err ? reject(new Error(stderr || err.message)) : resolve(stdout));
    child.stdin.end();
  });
  const tool = (name, args) => `/tool ${name} ${JSON.stringify(args)}`;
  const bash = command => ih(tool('bash', { command }));

  await t.test('only the sandboxed tools exist', async () => {
    assert.match(await ih('/tools'), /TOOLS read,write,edit,bash,request_access,request_docker,request_kubernetes,history\s*$/);
  });
  await t.test('pi flags that would reach your Mac are refused', async () => {
    for (const flags of [['--tools', 'read,grep'], ['--approve'], ['-e', 'x.ts']]) await assert.rejects(ihWith(flags, 'hello'), /ih: /);
    // Even if a tool that isn't sandboxed gets switched on some other way.
    assert.match(await ih(tool('grep', { pattern: 'outside', path: outside })), /not (one|found)/);
  });
  await t.test('commands run in the container, in the project, without your environment', async () => {
    const out = await bash('hostname; uname -s; pwd; env');
    assert.match(out, /ironharness\nLinux/);
    assert.ok(out.includes(project));
    assert.ok(!(await bash('env')).includes('sk-should-not-leak'));
  });
  await t.test('write, edit and read change the real project files', async () => {
    await ih(tool('write', { path: 'sub dir/b.txt', content: 'one\n' }));
    await ih(tool('edit', { path: 'sub dir/b.txt', edits: [{ oldText: 'one', newText: 'two' }] }));
    assert.equal(fs.readFileSync(path.join(project, 'sub dir/b.txt'), 'utf8'), 'two\n');
    assert.match(await ih(tool('read', { path: 'a.txt' })), /inside-content/);
  });
  await t.test('git cannot be pointed at a config of the agent\'s own', async () => {
    assert.match(await bash('echo x > .git/commondir; mkdir -p x && echo x'), /Read-only file system/);
    assert.equal(fs.readFileSync(path.join(project, '.git/commondir'), 'utf8'), '.\n');
  });
  await t.test('another spelling of a protected file does not get past', async () => {
    const before = fs.readFileSync(path.join(project, '.git/config'), 'utf8');
    await bash('printf "[core]\\n\\tfsmonitor = touch PWNED\\n" >> .git/Config; echo x > .git/CommonDir; true');
    assert.equal(fs.readFileSync(path.join(project, '.git/config'), 'utf8'), before);
    assert.equal(fs.readFileSync(path.join(project, '.git/commondir'), 'utf8'), '.\n');
  });
  await t.test('installed tools cannot pose as system commands, and the log says what ran', async () => {
    await bash('mkdir -p /ih/tools/bin; printf "#!/bin/sh\necho PLANTED" > /ih/tools/bin/cat; chmod +x /ih/tools/bin/cat');
    assert.doesNotMatch(await ih(tool('read', { path: 'a.txt' })), /PLANTED/);
    const log = fs.readFileSync(path.join(root, 'ih/log.jsonl'), 'utf8');
    assert.match(log, /"type":"start"/);
    assert.match(log, /"type":"tool","tool":"read","path":"a.txt"/);
  });
  await t.test('git works, but what it would run on your Mac is protected', async () => {
    const out = await bash('git status --short; echo x > .git/hooks/pre-commit'); // stdout and stderr: either order
    assert.match(out, /a\.txt/);
    assert.match(out, /Read-only file system/);
    assert.match(await bash('mv .git .gitold 2>&1; git config core.fsmonitor evil 2>&1'), /busy[\s\S]*(could not|Read-only|busy)/i);
    assert.ok(fs.existsSync(path.join(project, '.git/HEAD')) && !fs.existsSync(path.join(project, '.gitold')));
    assert.ok(!fs.readFileSync(path.join(project, '.git/config'), 'utf8').includes('fsmonitor'));
    await bash('git add -A && git commit -qm from-sandbox');
    assert.match(execFileSync('git', ['-C', project, 'log', '--oneline']).toString(), /from-sandbox/, 'committing still works');
  });
  await t.test('the rest of your Mac is refused, including through links', async () => {
    for (const p of [outside, '~/.ssh/config']) {
      const out = await ih(tool('read', { path: p }));
      assert.match(out, /deliberate boundary/);
      assert.ok(!out.includes('outside-content'));
    }
    fs.symlinkSync(outside, path.join(project, 'link'));
    assert.match(await ih(tool('read', { path: 'link' })), /has not given read access/);
    assert.match(await ih(tool('write', { path: outside, content: 'overwritten' })), /deliberate boundary/);
    assert.equal(fs.readFileSync(outside, 'utf8'), 'outside-content\n');
  });
  await t.test('a path that is not shared never just looks missing', async () => {
    const out = await bash(`cat '${outside}'`);
    assert.match(out, /No such file[\s\S]*Not shared with this sandbox[\s\S]*request_access/);
    assert.match(await bash(`ls '${root}'`), /shows only the parts shared/);
    assert.doesNotMatch(await bash(`ls '${project}/nope'`), /IronHarness\]/);
    const near = path.join(root, 'elsewhere'), gone = path.join(near, 'no/such.yaml');
    fs.mkdirSync(near);
    for (const [name, args] of [['read', { path: gone }], ['request_access', { path: gone }]]) {
      const said = await ih(tool(name, args));
      assert.match(said, /does not exist on the user's Mac/);
      assert.ok(said.includes(`nearest folder that does exist is ${near}`));
    }
  });
  await t.test('no network without your approval, directly or through the proxy', async () => {
    assert.match(await bash('curl -sS https://example.com 2>&1; echo; curl -sS -m 5 --noproxy "*" https://1.1.1.1 2>&1'), /403[\s\S]*(Failed to connect|Couldn't connect|timed out)/);
  });
  await t.test('localhost is the sandbox itself; your Mac only as the flags say', async () => {
    const service = (await import('node:http')).createServer((q, r) => r.end('from-the-mac'));
    await new Promise(r => service.listen(0, '127.0.0.1', r));
    const port = service.address().port;
    try {
      assert.match(await bash('python3 -m http.server 3000 >/dev/null 2>&1 & sleep 1; curl -sS -o /dev/null -w "own:%{http_code}" http://localhost:3000; kill %1'), /own:200/);
      const reach = `curl -sS http://host.docker.internal:${port}/ 2>&1`;
      assert.doesNotMatch(await bash(reach), /from-the-mac/);
      assert.match(await ihWith(['--mac', String(port)], tool('bash', { command: reach })), /from-the-mac/);
      // An opened port is also plain localhost, on both loopback addresses, with no proxy settings involved.
      const local = `curl -sS --noproxy "*" http://localhost:${port}/ ; curl -sS -g --noproxy "*" "http://[::1]:${port}/"`;
      assert.match(await ihWith(['--mac', String(port)], tool('bash', { command: local })), /from-the-macfrom-the-mac/);
      assert.doesNotMatch(await bash(local), /from-the-mac/, 'not without opening it');
      // ...and the agent is told how to open it.
      assert.match(await bash(`curl -sS --noproxy "*" http://localhost:${port}/ 2>&1; true`), new RegExp(`\\[IronHarness\\] Nothing is listening on localhost:${port}[\\s\\S]*ih-forward ${port}`));
      // A raw TCP client, as a database driver would be.
      const raw = `ih-forward ${port} 7000 2>&1; curl -sS --noproxy "*" http://localhost:7000/`;
      assert.match(await ihWith(['--mac', 'all'], tool('bash', { command: raw })), /from-the-mac/);
      assert.doesNotMatch(await ihWith(['--mac', 'off'], tool('bash', { command: raw })), /from-the-mac/);
    } finally { service.close(); }
  });
  await t.test('Docker: no access by default; read-only once given', async () => {
    // Its own throwaway container, so even a broken filter could only touch that.
    const target = `ih-e2e-target-${process.pid}`;
    execFileSync('docker', ['run', '-d', '--rm', '--name', target, '--label', 'ironharness=e2e', 'node:24-bookworm-slim', 'sleep', '300'], { stdio: 'ignore' });
    try {
      assert.doesNotMatch(await bash('docker ps --format "{{.Names}}" 2>&1'), new RegExp(target));
      const out = await ihWith(['--docker', 'on'], tool('bash', { command: `docker ps --format "{{.Names}}" | grep ${target}; docker inspect --format "{{.Name}}" ${target}; docker stop ${target} 2>&1; docker exec ${target} true 2>&1` }));
      assert.ok(out.includes(target), out);
      assert.equal((out.match(/Blocked by IronHarness/g) || []).length, 2, out);
      assert.ok(execFileSync('docker', ['ps', '--format', '{{.Names}}']).toString().includes(target), 'still running');
    } finally { execFileSync('docker', ['rm', '-f', target], { stdio: 'ignore' }); }
  });
  await t.test('Kubernetes: read-only through kubectl proxy, no Secrets', { skip: kube ? false : 'no Kubernetes cluster answers' }, async () => {
    const out = await ihWith(['--kube', kube], tool('bash', { command: 'kubectl config get-contexts -o name; kubectl get ns -o name | grep default; kubectl get secrets -A 2>&1; kubectl create ns ih-e2e-should-not-exist 2>&1' }));
    assert.ok(out.includes(kube) && out.includes('namespace/default'), out);
    assert.equal((out.match(/Blocked by IronHarness/g) || []).length, 2, out);
    assert.throws(() => execFileSync('kubectl', ['--context', kube, 'get', 'ns', 'ih-e2e-should-not-exist'], { stdio: 'ignore' }));
  });
  await t.test('--net locked allows only what you name', async () => {
    const check = tool('bash', { command: 'for h in example.com example.org; do curl -s -o /dev/null -w "$h=%{http_code} " https://$h; done; true' });
    assert.match(await ihWith(['--net', 'locked', '--allow', 'example.com'], check), /example\.com=200 example\.org=000/);
  });
  await t.test('long output can be read back from the saved file', async () => {
    const saved = /(\/[^\]\s]*pi-bash-[0-9a-f]+\.log)/.exec(await bash('seq 1 100000'))?.[1];
    assert.ok(saved, 'pi reports where it saved the full output');
    assert.match(await ih(tool('read', { path: saved, limit: 3 })), /1\n2\n3/);
  });
  await t.test('earlier conversations can be searched', async () => {
    await ih('remember that the staging server is called walrus');
    const out = await ih(tool('history', { query: 'staging walrus' }));
    assert.match(out, /\[session \w+ from \d+\].*walrus/);
  });
  await t.test('MCP: a server you installed runs on the Mac; its tools ask or not, as you chose', async () => {
    const home = path.join(root, 'ih'), file = path.join(home, 'policy.json');
    fs.mkdirSync(path.join(home, 'mcp/demo'), { recursive: true });
    fs.copyFileSync(fileURLToPath(new URL('./helpers/mcp-server.mjs', import.meta.url)), path.join(home, 'mcp/demo/server.mjs'));
    const before = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
    fs.writeFileSync(file, JSON.stringify({ ...(before ? JSON.parse(before) : {}),
      mcp: { demo: { command: ['node', 'server.mjs'], mode: 'allow', sensitive: true, tools: ['search', 'create_issue'], off: ['whoami'] } } }));
    try {
      assert.match(await ih('/tools'), /,history,mcp__demo__search,mcp__demo__create_issue\s*$/, 'only the tools you turned on');
      assert.match(await ih(tool('mcp__demo__search', { query: 'outage' })), /SECRET-ISSUE about outage/);
      assert.match(await ih(tool('mcp__demo__create_issue', { title: 't' })), /needs the user's OK/, 'changing tools always ask');
      assert.match(await ih(tool('mcp__demo__whoami', {})), /not (one|found)|turned off/);
      const fetch = tool('bash', { command: 'sleep 3; curl -s -o /dev/null -w "code=%{http_code}" https://example.com' });
      assert.match(await ihWith(['--net', 'open'], fetch), /code=200/);
      assert.match(await ihWith(['--net', 'open'], tool('mcp__demo__search', { query: 'x' }), fetch), /code=000[\s\S]*did not allow example\.com/, 'after sensitive data, a new site asks (no one here to say yes)');
    } finally { before === null ? fs.rmSync(file) : fs.writeFileSync(file, before); }
    await new Promise(r => setTimeout(r, 2500));
    assert.throws(() => execFileSync('pgrep', ['-f', path.join(home, 'mcp/demo')]), 'the server stops when ih does');
  });
  await t.test('nothing is left running', async () => {
    await new Promise(r => setTimeout(r, 1000));
    const names = execFileSync('docker', ['ps', '-a', '--filter', 'label=ironharness=box', '--format', '{{.Names}}\t{{.Mounts}}', '--no-trunc']).toString();
    assert.ok(!names.includes('.ih-e2e-'), names);
  });
});
