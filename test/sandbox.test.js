// Sandbox launcher + live mounts. Needs bwrap, socat, python3 and unprivileged userns.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { createStore, cagePaths } from '../src/core/store.js';
import { launch } from '../src/sandbox/launch.js';
import { create as createMounts, validateMount } from '../src/sandbox/mounts.js';
import { hasBin } from '../src/sandbox/bins.js';

const skip = !(hasBin('bwrap') && hasBin('socat')) && 'bwrap/socat not available';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cage-sbx-'));
const paths = cagePaths(path.join(tmp, 'home'));
let store, mounts, stub, seen = [];

// Stub host proxy on run/proxy.sock: answers absolute-URI requests and CONNECT tunnels
// to "allowed.test" with a fixed page; 403 for everything else. Records request lines.
function startStub() {
  return new Promise(res => {
    stub = net.createServer(sock => {
      let buf = '';
      const onData = d => {
        buf += d;
        if (!buf.includes('\r\n\r\n')) return;
        sock.off('data', onData);
        const line = buf.split('\r\n')[0];
        seen.push(line);
        const [method, target] = line.split(' ');
        const page = 'HTTP/1.1 200 OK\r\nContent-Length: 10\r\nConnection: close\r\n\r\nstub-proxy';
        if (method === 'CONNECT' && target === 'allowed.test:80') {
          sock.write('HTTP/1.1 200 Connection established\r\n\r\n');
          sock.once('data', () => sock.end(page));
        } else if (method !== 'CONNECT' && target.startsWith('http://allowed.test')) sock.end(page);
        else sock.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
      };
      sock.on('data', onData);
      sock.on('error', () => {});
    }).listen(paths.proxySock, res);
  });
}

// An "agent" inside the sandbox that runs shell commands sent over stdin.
const DRIVER = `const {spawnSync}=require('child_process');
require('readline').createInterface({input:process.stdin}).on('line',l=>{const {id,sh}=JSON.parse(l);
const r=spawnSync('sh',['-c',sh],{encoding:'utf8'});
process.stdout.write(JSON.stringify({id,code:r.status,out:r.stdout,err:r.stderr})+'\\n');});`;

async function startAgent() {
  const sb = launch({ store, paths, cmd: ['node', '-e', DRIVER], stdio: ['pipe', 'pipe', 'inherit'] });
  await sb.ready;
  const waiting = new Map();
  let n = 0;
  createInterface({ input: sb.child.stdout }).on('line', l => { const r = JSON.parse(l); waiting.get(r.id)(r); });
  sb.sh = cmd => new Promise(res => { const id = ++n; waiting.set(id, res); sb.child.stdin.write(JSON.stringify({ id, sh: cmd }) + '\n'); });
  sb.js = (code) => {
    const f = `t${Math.random().toString(36).slice(2)}.cjs`;
    fs.writeFileSync(path.join(paths.workspace, f), code);
    return sb.sh(`node /workspace/${f}`);
  };
  sb.stop = async () => { sb.child.stdin.end(); await sb.exited; };
  return sb;
}

const setMounts = async list => { store.update(p => { p.mounts = list; }); await mounts.sync(); };
const logLines = () => fs.readFileSync(paths.log, 'utf8').trim().split('\n').map(JSON.parse);

before(async () => {
  if (skip) return;
  store = createStore(paths);
  await startStub();
  mounts = createMounts({ store, paths, pollMs: 200 });
  await mounts.start();
});
after(async () => {
  if (skip) return;
  await mounts.stop();
  stub.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('no direct network inside, only loopback', { skip }, async () => {
  const host = net.createServer(s => s.end('host')).listen(0, '127.0.0.1');
  await new Promise(r => host.once('listening', r));
  const abstract = net.createServer(s => s.end('x')).listen(`\0pi-cage-test-${process.pid}`);
  const sb = await startAgent();
  try {
    const ifs = await sb.sh("tail -n +3 /proc/net/dev | cut -d: -f1 | tr -d ' '");
    assert.equal(ifs.out.trim(), 'lo');
    const r = await sb.js(`
      const net=require('net'), dns=require('dns');
      const tryConn=o=>new Promise(res=>{const s=net.connect(o);s.on('connect',()=>{s.destroy();res('CONNECTED')});s.on('error',e=>res(e.code));setTimeout(()=>res('TIMEOUT'),3000)});
      (async()=>{
        const out={};
        out.internet=await tryConn({host:'1.1.1.1',port:443});
        out.hostLoopback=await tryConn({host:'127.0.0.1',port:${host.address().port}});
        out.abstract=await tryConn({path:'\\0pi-cage-test-${process.pid}'});
        out.dns=await new Promise(res=>dns.lookup('example.com',e=>res(e?e.code:'RESOLVED')));
        console.log(JSON.stringify(out));
      })();`);
    const out = JSON.parse(r.out);
    assert.equal(out.internet, 'ENETUNREACH');
    assert.equal(out.hostLoopback, 'ECONNREFUSED');       // the host's 127.0.0.1 is not ours
    assert.notEqual(out.abstract, 'CONNECTED');           // host abstract sockets are in another netns
    assert.notEqual(out.dns, 'RESOLVED');
    const curl = await sb.sh('if command -v curl >/dev/null; then curl -s -m 3 --noproxy "*" -o /dev/null -w "%{http_code}" http://1.1.1.1/; else echo none; fi');
    assert.ok(['000', 'none'].includes(curl.out.trim()), curl.out);
  } finally { await sb.stop(); host.close(); abstract.close(); }
});

test('only the proxy socket is reachable; env, cwd and hidden home', { skip }, async () => {
  const mcp = net.createServer().listen(paths.mcpSock);
  const sb = await startAgent();
  try {
    seen = [];
    const r = await sb.js(`
      (async()=>{
        const ok=await fetch('http://allowed.test/hello').then(r=>r.text(),e=>'ERR '+(e.cause?.code||e));
        const bad=await fetch('https://denied.test/').then(r=>'STATUS '+r.status,e=>'ERR');
        console.log(JSON.stringify({ok,bad,env:{H:process.env.HTTP_PROXY,S:process.env.HTTPS_PROXY,N:process.env.NO_PROXY,
          U:process.env.NODE_USE_ENV_PROXY,P:process.env.PI_CODING_AGENT_DIR,O:process.env.PI_OFFLINE},cwd:process.cwd()}));
      })();`);
    const out = JSON.parse(r.out);
    assert.equal(out.ok, 'stub-proxy');
    assert.equal(out.bad, 'ERR');
    assert.ok(seen.some(l => l.includes('allowed.test')), seen.join('|'));
    assert.ok(seen.some(l => l.startsWith('CONNECT denied.test:443')), seen.join('|'));
    assert.deepEqual(out.env, { H: 'http://127.0.0.1:3128', S: 'http://127.0.0.1:3128', N: '', U: '1', P: '/cage/pi-agent', O: '1' });
    assert.equal(out.cwd, '/workspace');
    assert.equal((await sb.sh('ls /run/cage')).out.split('\n').filter(Boolean).sort().join(','), 'egress,socat');
    assert.equal((await sb.sh('ls /run/cage/egress')).out.trim(), 'proxy.sock');
    // find's -type trusts d_type, which is wrong for bind-mounted sockets; test each path.
    const socks = await sb.sh('find / \\( -path /proc -o -path /usr -o -path /dev \\) -prune -o -print 2>/dev/null | while read -r f; do [ -S "$f" ] && echo "$f"; done; true');
    assert.deepEqual([...new Set(socks.out.split('\n').filter(Boolean))], ['/run/cage/egress/proxy.sock']);
    assert.equal((await sb.sh(`test -e ${os.homedir()} && echo visible || echo hidden`)).out.trim(), 'hidden');
    assert.equal((await sb.sh('ls /home')).out.trim(), 'agent');
    assert.notEqual((await sb.sh(`test -e /proc/${process.pid}/root && echo y`)).out.trim(), 'y');
    assert.equal(mounts.list().length, 1);
  } finally { await sb.stop(); mcp.close(); }
  assert.equal(mounts.list().length, 0);
  assert.deepEqual(fs.readdirSync(path.join(paths.run, 'sandboxes')), []);
});

test('proxy restart is picked up live; egress dir is read-only', { skip }, async () => {
  const sb = await startAgent();
  const get = () => sb.js(`fetch('http://allowed.test/x').then(r=>r.text(),e=>'ERR').then(t=>console.log(t))`);
  try {
    assert.equal((await get()).out.trim(), 'stub-proxy');
    await new Promise(r => stub.close(r));
    fs.rmSync(paths.proxySock, { force: true });
    await startStub();
    assert.equal((await get()).out.trim(), 'stub-proxy', 'new socket visible inside');
    const w = await sb.sh('touch /run/cage/egress/planted; rm -f /run/cage/egress/proxy.sock');
    assert.match(w.err, /Read-only/);
    assert.deepEqual(fs.readdirSync(paths.egress), ['proxy.sock']);
  } finally { await sb.stop(); }
});

test('TIOCSTI is blocked inside the sandbox', { skip }, async () => {
  const sb = await startAgent();
  try {
    const r = await sb.sh(`python3 -c "
import fcntl, errno, os
try:
    fcntl.ioctl(0, 0x5412, b'x'); print('ALLOWED')
except OSError as e: print(errno.errorcode[e.errno])"`);
    assert.equal(r.out.trim(), 'EPERM', r.err);
  } finally { await sb.stop(); }
});

test('live add, ro->rw, rw->ro and remove take effect in a running sandbox', { skip }, async () => {
  const share = fs.mkdtempSync(path.join(tmp, 'share-'));
  fs.writeFileSync(path.join(share, 'a.txt'), 'hello');
  await setMounts([]);
  const sb = await startAgent();
  try {
    assert.equal((await sb.sh('ls /mnt')).out, '');
    await setMounts([{ name: 'notes', host_path: share, mode: 'ro' }]);
    assert.equal((await sb.sh('cat /mnt/notes/a.txt')).out, 'hello');
    let w = await sb.sh('echo x > /mnt/notes/b.txt');
    assert.notEqual(w.code, 0); assert.match(w.err, /Read-only/);
    assert.match((await sb.sh('grep " /mnt/notes " /proc/self/mountinfo')).out, / ro,nosuid,nodev/);

    await setMounts([{ name: 'notes', host_path: share, mode: 'rw' }]);
    w = await sb.sh('echo written > /mnt/notes/b.txt');
    assert.equal(w.code, 0, w.err);
    assert.equal(fs.readFileSync(path.join(share, 'b.txt'), 'utf8'), 'written\n');

    await setMounts([{ name: 'notes', host_path: share, mode: 'ro' }]);
    w = await sb.sh('echo again > /mnt/notes/b.txt');
    assert.notEqual(w.code, 0);
    assert.equal(fs.readFileSync(path.join(share, 'b.txt'), 'utf8'), 'written\n');

    await setMounts([{ name: 'notes', host_path: share, mode: 'off' }]);
    assert.notEqual((await sb.sh('test -e /mnt/notes')).code, 0);
    assert.equal((await sb.sh('ls /mnt')).out, '');

    // Purely event-driven (no sync): wait for the change listener to apply it.
    store.update(p => { p.mounts = [{ name: 'later', host_path: share, mode: 'ro' }]; });
    let ok = false;
    for (let i = 0; i < 50 && !ok; i++) {
      ok = (await sb.sh('cat /mnt/later/a.txt')).out === 'hello';
      if (!ok) await new Promise(r => setTimeout(r, 100));
    }
    assert.ok(ok, 'mount from change event did not appear');
    await setMounts([]);
    const acts = logLines().filter(e => e.type === 'mount' && e.name === 'notes').map(e => e.action + (e.mode ? ':' + e.mode : ''));
    assert.deepEqual(acts, ['add:ro', 'mode:rw', 'mode:ro', 'remove']);
  } finally { await sb.stop(); }
});

test('current mounts are applied at sandbox start', { skip }, async () => {
  const share = fs.mkdtempSync(path.join(tmp, 'share-'));
  fs.writeFileSync(path.join(share, 'x'), 'start');
  store.update(p => { p.mounts = [{ name: 'boot', host_path: share, mode: 'ro' }]; });
  // cmd runs right after the go-ahead: mount must already be there.
  const sb = launch({ store, paths, cmd: ['cat', '/mnt/boot/x'], stdio: ['ignore', 'pipe', 'inherit'] });
  let out = '';
  sb.child.stdout.on('data', d => { out += d; });
  assert.equal((await sb.exited).code, 0);
  assert.equal(out, 'start');
  await setMounts([]);
});

test('host_path validation refuses secrets, the cage home and non-dirs', { skip }, async () => {
  const fakeHome = fs.mkdtempSync(path.join(tmp, 'fakehome-'));
  fs.mkdirSync(path.join(fakeHome, '.ssh'));
  fs.mkdirSync(path.join(fakeHome, 'proj'));
  fs.symlinkSync(path.join(fakeHome, '.ssh'), path.join(fakeHome, 'proj', 'sneaky'));
  fs.writeFileSync(path.join(fakeHome, 'file'), '');
  const v = (host_path, extra = {}) => validateMount({ name: 'x', mode: 'ro', host_path, ...extra }, paths, { home: fakeHome });
  assert.equal(v(path.join(fakeHome, 'proj')).ok, true);
  for (const bad of [path.join(fakeHome, '.ssh'), path.join(fakeHome, 'proj/sneaky'), fakeHome, '/',
                     paths.workspace, paths.home, path.join(fakeHome, 'file'), path.join(fakeHome, 'nope'), 'relative/dir', '/etc'])
    assert.equal(v(bad).ok, false, bad);
  assert.equal(v(path.join(fakeHome, 'proj'), { name: '../x' }).ok, false);
  assert.equal(v(path.join(fakeHome, 'proj'), { mode: 'rwx' }).ok, false);
  // Refusals are logged and never mounted.
  await setMounts([{ name: 'cage', host_path: paths.workspace, mode: 'rw' }]);
  assert.ok(logLines().some(e => e.action === 'refused' && e.name === 'cage'));
  await setMounts([]);
});

test('the agent cannot remount, unmount, tamper with /mnt or escape', { skip }, async () => {
  const share = fs.mkdtempSync(path.join(tmp, 'share-'));
  fs.writeFileSync(path.join(share, 'marker'), 'm');
  await setMounts([{ name: 'notes', host_path: share, mode: 'ro' }]);
  const sb = await startAgent();
  try {
    const fails = async cmd => { const r = await sb.sh(cmd); assert.notEqual(r.code, 0, `${cmd} succeeded: ${r.out}`); };
    await fails('mount -o remount,bind,rw /mnt/notes');
    await fails('umount /mnt/notes');
    await fails('umount -l /mnt/notes');
    await fails('mount -t tmpfs x /mnt/notes');
    await fails('unshare -Urm true');
    await fails('unshare -m true');
    await fails('echo x > /mnt/notes/new');
    await fails('mv /mnt/notes /mnt/other');
    await fails('ln -s / /mnt/evil');
    await fails('mkdir /mnt/evil');
    await fails('touch /usr/evil');
    await fails('chmod 777 /mnt');
    await fails(`ls /proc/${process.pid}`);
    assert.match((await sb.sh('grep CapEff /proc/self/status')).out, /0000000000000000/);
    assert.match((await sb.sh('grep CapBnd /proc/self/status')).out, /0000000000000000/);
    assert.match((await sb.sh('grep NoNewPrivs /proc/self/status')).out, /1/);
    assert.equal((await sb.sh('cat /mnt/notes/marker')).out, 'm');
    assert.ok(!fs.existsSync(path.join(share, 'new')));

    // Race the /mnt write window: the agent hammers /mnt with symlinks/dirs/renames while
    // the host adds and removes a mount. Every add must end as a real mount or a refusal.
    const flag = path.join(paths.workspace, 'stop-race');
    const racer = sb.js(`const fs=require('fs');let n=0;
      while(!fs.existsSync('/workspace/stop-race')){
        try{fs.symlinkSync('/','/mnt/evil');n++}catch{}
        try{fs.mkdirSync('/mnt/evil/x')}catch{}
        try{fs.renameSync('/mnt/evil','/mnt/moved')}catch{}
        try{fs.rmdirSync('/mnt/moved')}catch{} try{fs.unlinkSync('/mnt/moved')}catch{}
      }console.log(n)`);
    // The racer occupies the driver, so check from the host via /proc/<pid>/mountinfo.
    for (let i = 0; i < 15; i++) {
      await setMounts([{ name: 'notes', host_path: share, mode: 'ro' }, { name: 'evil', host_path: share, mode: 'ro' }]);
      const sbx = mounts.list()[0];
      const mi = fs.readFileSync(`/proc/${sbx.pid}/mountinfo`, 'utf8');
      const evil = mi.split('\n').filter(l => / \/mnt\/evil /.test(l));
      if (sbx.mounts.some(m => m.name === 'evil')) assert.equal(evil.length, 1);
      assert.ok(!/ \/mnt\/moved /.test(mi), 'mount landed at a tampered location');
      await setMounts([{ name: 'notes', host_path: share, mode: 'ro' }]);
    }
    fs.writeFileSync(flag, '');
    const raced = await racer;  // /mnt never turns rw for the agent, so nothing may land
    assert.equal(raced.out.trim(), '0', 'agent managed to create a symlink in /mnt');
    const evs = logLines().filter(e => e.name === 'evil' && e.sandbox === sb.id);
    assert.ok(evs.length > 0);
    for (const e of evs) assert.ok(e.action === 'add' || e.action === 'remove', JSON.stringify(e));
    // After all that, a clean add still works and shows the host file.
    await setMounts([{ name: 'notes', host_path: share, mode: 'ro' }, { name: 'evil', host_path: share, mode: 'ro' }]);
    const fin = await sb.sh('cat /mnt/evil/marker; test -L /mnt/evil && echo LINK');
    assert.equal(fin.out, 'm', JSON.stringify({ fin, log: logLines().filter(e => e.name === 'evil').slice(-4), ls: (await sb.sh('ls -la /mnt')).out }));
    await setMounts([]);
  } finally { await sb.stop(); }
});
