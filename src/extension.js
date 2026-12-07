// IronHarness as a pi extension. pi runs on your Mac as usual (your login, model, sessions, keys);
// everything the model does with its tools happens in a Docker sandbox, and whenever it wants more
// than the project folder you get asked, right there in the terminal.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createPolicy, DEFAULT_DENY } from './policy.js';
import { create as createProxy, NET_MODES, MAC_MODES } from './proxy.js';
import { createSandbox } from './sandbox.js';
import { createVoice } from './voice.js';
import { checkShare, realPath, within } from './paths.js';
import { unsafeProjectFiles } from './guard.js';

export const TOOLS = ['read', 'write', 'edit', 'bash', 'request_access'];

// Paths that mean the sandbox's own filesystem, never a request for something on your Mac.
const SANDBOX_OWN = /^\/(tmp|ih|home\/node|usr|bin|sbin|lib\w*|etc|opt|proc|sys|dev|var|run)(\/|$)/;

const REFUSED = what => `${what} This is a deliberate boundary the user set, not a fault to fix. Do not work around it; ` +
  `tell the user what you needed and why, then carry on with what you can.`;

export const SANDBOX_NOTES = `
## Sandbox

Your tools (bash, read, write, edit) run inside a Linux container on the user's Mac, not on the Mac itself.

- The project folder is mounted at its real path, so paths the user pastes work as-is.
- Sharing something new restarts the container: background processes stop and /tmp is emptied.
- Nothing else on the Mac is visible. To see another file or folder, call read on it (the user is asked)
  or request_access before using it from bash.
- Network access goes through a proxy the user controls. Depending on their settings a new site is refused,
  allowed, or asked about (the command pauses until they answer).
- localhost is this container, plus any ports on the user's computer listed below, which you use at
  localhost:<port> as normal. For a port that isn't listed, use host.docker.internal:<port> (HTTP) or run
  "ih-forward <port> &" first; the user may be asked.
- git hooks and .git/config are read-only (so e.g. "git remote add" and "git push -u" fail). There is no apt or sudo; install tools with npm install -g,
  pip install --user, uv tool install, go install or cargo install (they persist between sessions).
- If something is refused, do not look for another route. Say what you needed and why, and let the user decide.
- Do not send the user's files or code anywhere unless they asked for exactly that.
`;

// Dialog text can come from the agent (its reason, file names it chose). Control characters could
// repaint the question you are answering.
export const clean = s => String(s).replace(/[\p{Cc}\p{Cf}\u2028\u2029]+/gu, ' ').trim();
const tilde = p => { const h = os.homedir(); return clean(within(p, h) ? '~' + p.slice(h.length) : p); };
// A question can appear while you're typing; ignore Enter for a moment so it isn't answered by accident.
const SETTLE_MS = 700;

export function createExtension({ piSdk, tui, paths, project, repo = null, env = {}, network = {} }) {
  const policy = createPolicy(paths);
  const token = crypto.randomBytes(24).toString('hex');
  const proxy = createProxy({ store: policy, auth: token, settings: network });
  const sandbox = createSandbox({ toolsDir: paths.tools, limits: policy.get().limits, env });
  const voice = createVoice({ config: () => policy.get().voice, modelsDir: paths.models });

  // Survives /new, /resume and /reload: one sandbox for as long as pi is open.
  let ui = null;           // the current session's ctx, when there is a terminal to ask in
  let ready = null;
  let queue = Promise.resolve();
  const refused = new Set(); // paths you said no to, so you aren't asked again and again
  let askedAt = 0;

  const ask = (title, options, opts) => { askedAt = Date.now(); return ui.ui.select(title, options, opts); };

  sandbox.share(project, 'rw');
  for (const s of policy.get().shares[project] || []) {
    try { sandbox.share(checkShare(s.path, { ironHome: paths.home }).path, s.mode); } catch { /* gone or moved */ }
  }

  function start() {
    if (!ready) {
      ready = (async () => {
        await proxy.start();
        sandbox.forward(proxy.openPorts());
        await sandbox.start({ port: proxy.port, token });
      })();
      ready.catch(() => { ready = null; });
    }
    return ready;
  }

  // pi can only show one dialog at a time.
  const inTurn = fn => { const r = queue.then(fn, fn); queue = r.catch(() => {}); return r; };

  function footer() {
    if (!ui) return;
    const { mode, mac } = proxy.state();
    const extra = sandbox.mounts.size - 1;
    const parts = ['⬢ sandboxed'];
    if (mode !== 'ask') parts.push(`net ${mode}`);
    if (mac !== 'ask') parts.push(`mac ${mac}`);
    const ports = proxy.openPorts();
    if (ports.length) parts.push(`localhost ${ports.map(p => ':' + p).join(' ')} → Mac`);
    if (extra > 0) parts.push(`+${extra} shared`);
    const wideOpen = mode === 'open' || mac === 'all';
    ui.ui.setStatus('ironharness', ui.ui.theme.fg(wideOpen ? 'warning' : 'dim', parts.join(' · ')));
  }

  // ---------- files ----------

  // In a subfolder or a linked worktree, git's own folder is outside what was shared.
  let offered = false;
  async function offerRepo() {
    if (offered || !ui || !repo) return;
    offered = true;
    let target;
    try { target = checkShare(repo, { ironHome: paths.home }).path; } catch { return; }
    if (!sandbox.modeOf(target)) await askShare(target, 'rw', 'This folder is part of that git repository; git needs it to work.');
  }

  function addShare(target, mode, { always = false } = {}) {
    sandbox.share(target, mode);
    if (always) policy.update(p => {
      const list = (p.shares[project] ||= []).filter(s => s.path !== target);
      p.shares[project] = [...list, { path: target, mode }];
    });
    policy.log({ type: 'share', path: target, mode, always });
    footer();
  }

  function removeShare(target) {
    if (target === project || !sandbox.unshare(target)) return false;
    policy.update(p => { p.shares[project] = (p.shares[project] || []).filter(s => s.path !== target); });
    policy.log({ type: 'share', path: target, mode: 'off' });
    footer();
    return true;
  }

  /** Ask to mount `target` (an existing, vetted host path). Returns true once it is available. */
  function askShare(target, want, note) {
    return inTurn(async () => {
      const have = sandbox.modeOf(target);
      if (have === 'rw' || (have && want === 'ro')) return true;
      if (!ui || refused.has(`${want}:${target}`)) return false;
      const verb = want === 'rw' ? 'read and change' : 'read';
      const YES = 'Yes, for this session';
      const ALWAYS = 'Yes, always for this project';
      const RW = 'Yes, and let it make changes';
      const NO = 'No';
      const answer = await ask(`Let the agent ${verb} ${tilde(target)}?${note ? `\n${note}` : ''}`,
        want === 'rw' ? [YES, ALWAYS, NO] : [YES, ALWAYS, RW, NO]);
      if (!answer || answer === NO) {
        if (answer === NO) refused.add(`${want}:${target}`);
        policy.log({ type: 'share', path: target, refused: true });
        return false;
      }
      addShare(target, answer === RW ? 'rw' : want, { always: answer === ALWAYS });
      return true;
    });
  }

  /**
   * Called before a file tool touches `p`. Returns the path to use inside the sandbox, asking you
   * first if it is somewhere on your Mac that isn't shared yet.
   */
  async function access(p, want) {
    await start();
    // Resolve symlinks as far as the path exists, so the question names what would really be opened.
    let head = p, tail = '';
    while (head !== path.dirname(head) && !fs.existsSync(head)) { tail = path.join(path.basename(head), tail); head = path.dirname(head); }
    const real = realPath(head);
    const full = tail ? path.join(real, tail) : real;
    const have = sandbox.modeOf(full);
    if (have === 'rw' || (have && want === 'ro')) return full;
    if (!have && SANDBOX_OWN.test(p)) return p;
    // A file that doesn't exist yet needs its folder; nothing on the Mac there means the sandbox's own.
    if (head === '/' || (tail && want === 'ro')) return full;
    let target;
    try { target = checkShare(real, { ironHome: paths.home }).path; }
    catch (e) { throw new Error(REFUSED(`${e.message}.`)); }
    if (!await askShare(target, want)) throw new Error(REFUSED(`The user has not given ${want === 'rw' ? 'write' : 'read'} access to ${target}.`));
    return full;
  }

  // ---------- tool backends ----------

  const sh = (script, ...args) => sandbox.run(['sh', '-c', script, 'sh', ...args]);

  // pi saves long command output to a file on the Mac and tells the model to read it from there.
  const spills = new RegExp(`^${os.tmpdir().replace(/\/+$/, '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/pi-bash-[0-9a-f]+\\.log$`);
  const isSpill = p => { try { return spills.test(p) && fs.lstatSync(p).isFile(); } catch { return false; } };

  const readOps = {
    access: async p => { if (!isSpill(p)) await sh('test -r "$1" || { echo "ENOENT: no such file or not readable: $1" >&2; exit 1; }', await access(p, 'ro')); },
    readFile: async p => isSpill(p) ? fs.readFileSync(p) : sandbox.run(['cat', '--', await access(p, 'ro')]),
    detectImageMimeType: async p => {
      if (isSpill(p)) return null;
      const t = (await sandbox.run(['file', '--mime-type', '-b', '--', await access(p, 'ro')])).toString().trim();
      return ['image/jpeg', 'image/png', 'image/gif', 'image/webp'].includes(t) ? t : null;
    },
  };
  const writeOps = {
    mkdir: async d => { await sandbox.run(['mkdir', '-p', '--', await access(d, 'rw')]); },
    writeFile: async (p, content) => { await sandbox.run(['sh', '-c', 'cat > "$1"', 'sh', await access(p, 'rw')], { input: content }); },
  };
  const editOps = {
    access: async p => { await sh('test -r "$1" && test -w "$1" || { echo "ENOENT: no such file or not writable: $1" >&2; exit 1; }', await access(p, 'rw')); },
    readFile: async p => sandbox.run(['cat', '--', await access(p, 'rw')]),
    writeFile: writeOps.writeFile,
  };
  const bashOps = {
    // `env` from pi is deliberately ignored: it is your Mac's environment, keys and all.
    exec: async (command, cwd, { onData, signal, timeout }) => {
      await start();
      // A resumed session can come from another folder; it gets the same checks as any other path.
      if (!sandbox.modeOf(cwd)) cwd = await access(cwd, 'rw');
      return sandbox.shell(command, cwd, { onData, signal, timeout });
    },
  };

  // ---------- network ----------

  proxy.on('pending', ({ id, host, port, mac }) => {
    inTurn(async () => {
      if (!proxy.listPending().some(p => p.id === id)) return;
      if (!ui) return proxy.decide(id, 'deny', { once: true });
      const gone = new AbortController();
      const onResolved = r => { if (r.id === id) gone.abort(); };
      proxy.on('resolved', onResolved);
      const YES = 'Yes, this agent until you quit';
      const ALWAYS = 'Yes, every agent from now on';
      const NO = 'No';
      const what = mac ? `port ${port} on your Mac` : `${clean(host)}${port === 443 || port === 80 ? '' : ':' + port}`;
      try {
        const answer = await ask(`Let the agent connect to ${what}?`, [YES, ALWAYS, NO], { signal: gone.signal });
        if (gone.signal.aborted) return;
        if (answer === YES) proxy.decide(id, 'session');
        else if (answer === ALWAYS) proxy.decide(id, 'allow');
        else proxy.decide(id, 'deny', { once: answer !== NO });
      } finally { proxy.off('resolved', onResolved); }
    });
  });

  proxy.on('alert', a => {
    if (!ui) return;
    if (a.kind !== 'upload-budget') return ui.ui.notify(a.message, 'warning');
    inTurn(async () => {
      const MORE = 'Let it send up to 20 MB';
      const answer = await ask(clean(a.message), ['Keep it blocked', MORE]);
      if (answer === MORE) proxy.raiseBudget(a.host, 20 * 1024);
    });
  });

  // Opened ports answer on the sandbox's own localhost, so ordinary docs and defaults work.
  proxy.on('rules', () => {
    sandbox.forward(proxy.openPorts()).catch(() => {});
    footer();
  });

  // ---------- /sandbox ----------

  const MODE_HELP = {
    off: 'no internet', locked: 'only sites allowed for this agent, never asks',
    ask: 'saved sites pass, anything new asks', open: 'any website',
  };
  const MAC_HELP = { off: 'nothing on your Mac', listed: 'only chosen ports', ask: 'asks for each port', all: 'every port on your Mac' };
  const USAGE = 'Usage: /sandbox [net off|locked|ask|open] [mac off|ask|all|<port>] [allow|block <site> [always]] [remove <site|port>]';

  function setMode(mode) {
    proxy.setMode(mode);
    footer();
    ui?.ui.notify(`Internet for this agent: ${mode} (${MODE_HELP[mode]})`, 'info');
  }
  function setMac(mac) {
    proxy.setMac(mac);
    footer();
    ui?.ui.notify(`Your Mac, for this agent: ${mac} (${MAC_HELP[mac]})`, 'info');
  }
  // A bare number means a port on this Mac.
  const asTarget = t => /^\d+$/.test(t) ? `mac:${t}` : t.replace(/^(mac|localhost|host\.docker\.internal):(?=\d+$)/, 'mac:');
  function setRule(raw, list, always = false) {
    const what = proxy.set(asTarget(raw), list, { always });
    footer();
    const scope = always ? 'every agent' : 'this agent';
    ui?.ui.notify(list ? `${what}: ${list === 'allow' ? 'allowed' : 'blocked'} for ${scope}` : `${what}: removed (saved list too, so for every agent)`, 'info');
  }

  /** Returns false if it didn't understand. */
  function networkCommand([verb, arg, extra]) {
    const always = extra === 'always';
    if (verb === 'net' && NET_MODES.includes(arg)) setMode(arg);
    else if (verb === 'net' && arg === 'on') setMode('ask');
    else if (verb === 'mac' && MAC_MODES.includes(arg)) setMac(arg);
    else if (verb === 'mac' && /^\d+$/.test(arg || '')) setRule(arg, 'allow', always);
    else if ((verb === 'allow' || verb === 'block') && arg) setRule(arg, verb, always);
    else if (verb === 'remove' && arg) setRule(arg, null);
    else return false;
    return true;
  }

  function shareCommand(raw, ctx) {
    const m = /^(.*?)(?:\s+(rw|--rw))?$/.exec(raw.trim());
    if (!m[1]) return ctx.ui.notify('Usage: /add-dir <file or folder> [rw]', 'warning');
    try {
      const { path: target } = checkShare(m[1], { cwd: ctx.cwd, ironHome: paths.home });
      const mode = m[2] ? 'rw' : 'ro';
      addShare(target, mode);
      refused.clear();
      ctx.ui.notify(`Shared ${tilde(target)} (${mode === 'rw' ? 'read and write' : 'read only'}) until you quit`, 'info');
    } catch (e) { ctx.ui.notify(e.message, 'error'); }
  }

  async function menu(ctx) {
    for (;;) {
      const me = proxy.state();
      const saved = policy.get().network;
      const pick = async (title, modes, help) => (await ctx.ui.select(title, modes.map(m => `${m} — ${help[m]}`)))?.split(' ')[0];
      const items = [
        [`Internet: ${me.mode} (${MODE_HELP[me.mode]}) — change`, async () => { const m = await pick('Internet, for this agent', NET_MODES, MODE_HELP); if (m) setMode(m); }],
        [`Your Mac: ${me.mac} (${MAC_HELP[me.mac]}) — change`, async () => { const m = await pick('Services on your Mac, for this agent', MAC_MODES, MAC_HELP); if (m) setMac(m); }],
        ['Allow a site or port…', async () => {
          const raw = (await ctx.ui.input('Site, or a port number on your Mac (add " always" for every agent)', 'github.com'))?.trim();
          if (raw) { const [t, extra] = raw.split(/\s+/); setRule(t, 'allow', extra === 'always'); }
        }],
      ];
      const rule = (label, target) => items.push([`${label} — remove`, () => setRule(target, null)]);
      for (const h of me.allow) rule(`Allowed (this agent): ${h}`, h);
      for (const n of me.ports) rule(`Allowed (this agent): Mac port ${n}`, `mac:${n}`);
      for (const h of me.block) rule(`Blocked (this agent): ${h}`, h);
      for (const h of saved.allow) rule(`Allowed (saved): ${h}`, h);
      for (const n of saved.mac_ports) rule(`Allowed (saved): Mac port ${n}`, `mac:${n}`);
      for (const h of saved.deny.filter(h => !DEFAULT_DENY.includes(h))) rule(`Blocked (saved): ${h}`, h);
      for (const [p, mode] of sandbox.mounts) {
        if (p !== project) items.push([`Shared: ${tilde(p)} (${mode === 'rw' ? 'read/write' : 'read'}) — stop sharing`, () => { removeShare(p); }]);
      }
      items.push(['Share a file or folder…', async () => {
        const raw = await ctx.ui.input('Path to share (add " rw" to allow changes)', '~/Documents/notes');
        if (raw) shareCommand(raw, ctx);
      }]);
      items.push(['Done', null]);
      const picked = await ctx.ui.select(`Sandbox: ${tilde(project)} is read/write`, items.map(i => i[0]));
      const action = items.find(i => i[0] === picked)?.[1];
      if (!action) return;
      await action();
    }
  }

  // ---------- voice ----------

  let dictation = null; // { timer, busy, live }

  const showVoice = (ctx, text) => ctx.ui.setWidget('ih-voice', text ? [text] : undefined);

  async function startDictation(ctx) {
    const d = dictation = { busy: true, live: '', since: Date.now() };
    showVoice(ctx, 'starting microphone…');
    try { await voice.start({ onMax: () => stopDictation(ctx) }); }
    catch (e) { dictation = null; showVoice(ctx); return ctx.ui.notify(`Voice: ${e.message}`, 'error'); }
    d.busy = false;
    const draw = () => {
      const s = Math.floor((Date.now() - d.since) / 1000);
      showVoice(ctx, `● ${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}  ${d.live ? '…' + d.live.slice(-90) : 'listening'}   (${policy.get().voice.key} to finish, esc to discard)`);
    };
    draw();
    let transcribing = false;
    d.timer = setInterval(async () => {
      draw();
      if (transcribing) return;
      transcribing = true;
      try { const t = await voice.partial(); if (dictation === d && t) d.live = t; } catch {} finally { transcribing = false; }
    }, 1000);
  }

  async function stopDictation(ctx, discard = false) {
    const d = dictation;
    if (!d || d.busy) return;
    d.busy = true;
    clearInterval(d.timer);
    try {
      if (discard) return void voice.cancel();
      showVoice(ctx, 'transcribing…');
      const text = await voice.stop();
      if (text) ctx.ui.pasteToEditor(text + ' ');
      else ctx.ui.notify('Voice: heard nothing', 'warning');
    } catch (e) { ctx.ui.notify(`Voice: ${e.message}`, 'error'); }
    finally { dictation = null; showVoice(ctx); }
  }

  const toggleDictation = ctx => dictation ? stopDictation(ctx) : startDictation(ctx);

  // ---------- wiring ----------

  return function ironharness(pi) {
    const wrap = (create, operations, extra = {}) => {
      const base = create(project, { operations, ...extra });
      pi.registerTool({ ...base, execute: (id, params, signal, onUpdate, ctx) =>
        create(ctx?.cwd || project, { operations, ...extra }).execute(id, params, signal, onUpdate, ctx) });
    };
    wrap(piSdk.createReadToolDefinition, readOps);
    wrap(piSdk.createWriteToolDefinition, writeOps);
    wrap(piSdk.createEditToolDefinition, editOps);
    wrap(piSdk.createBashToolDefinition, bashOps, { exposeSessionEnvironment: false });

    pi.registerTool({
      name: 'request_access',
      label: 'Request access',
      description: 'Ask the user to make a file or folder on their Mac (outside the project) available in the sandbox, at the same path. Use before running bash commands on it.',
      parameters: { type: 'object', required: ['path'], properties: {
        path: { type: 'string', description: 'Absolute path, or ~/...' },
        write: { type: 'boolean', description: 'true only if you need to change it' },
        reason: { type: 'string', description: 'One short sentence shown to the user' },
      } },
      async execute(_id, params, _signal, _onUpdate, ctx) {
        await start();
        const { path: target } = checkShare(params.path, { cwd: ctx.cwd, ironHome: paths.home });
        const want = params.write ? 'rw' : 'ro';
        const ok = await askShare(target, want, params.reason ? `Agent says: "${clean(params.reason).slice(0, 200)}"` : '');
        if (!ok) throw new Error(REFUSED(`The user has not given access to ${target}.`));
        return { content: [{ type: 'text', text: `${target} is now available (${sandbox.modeOf(target) === 'rw' ? 'read and write' : 'read only'}) at that same path.` }], details: {} };
      },
    });

    // `!command` typed by you runs in the sandbox too, so what you see matches what the agent sees.
    pi.on('user_bash', () => ({ operations: bashOps }));

    pi.on('before_agent_start', async event => {
      const ports = proxy.openPorts();
      const opened = ports.length ? `\nOn the user's computer, reachable right now: ${ports.map(p => `localhost:${p}`).join(', ')}\n` : '';
      return { systemPrompt: event.systemPrompt + '\n' + SANDBOX_NOTES + opened };
    });

    pi.on('session_start', async (_event, ctx) => {
      ui = ctx.hasUI ? ctx : null;
      const unsafe = unsafeProjectFiles(project, repo);
      if (unsafe) { ctx.ui.notify(unsafe, 'error'); console.error(`ironharness: ${unsafe}`); process.exit(1); }
      // Warm the sandbox up without holding the prompt back. `ui` is null again if the session has ended.
      start().then(offerRepo).catch(e => ui?.ui.notify(`Sandbox failed to start: ${e.message}`, 'error'));
      footer();
      if (!ui) return;
      ui.ui.onTerminalInput(data => {
        if (tui.isKeyRelease(data)) return;
        if (Date.now() - askedAt < SETTLE_MS && tui.matchesKey(data, 'enter')) return { consume: true };
        if (tui.matchesKey(data, policy.get().voice.key)) { toggleDictation(ctx); return { consume: true }; }
        if (dictation && tui.matchesKey(data, 'escape')) { stopDictation(ctx, true); return { consume: true }; }
      });
    });

    pi.on('session_shutdown', async event => {
      if (dictation) await stopDictation(ui, true);
      ui = null;
      if (event.reason !== 'quit') return;
      await ready?.catch(() => {}); // don't tear down half-started containers
      await sandbox.stop();
      await proxy.stop();
      ready = null;
    });

    pi.registerCommand('sandbox', {
      description: 'What this agent can reach: internet, your Mac, sites, shared folders',
      handler: async (args, ctx) => {
        const words = args.trim().split(/\s+/).filter(Boolean);
        if (!words.length) return menu(ctx);
        if (!networkCommand(words)) ctx.ui.notify(USAGE, 'warning');
      },
    });
    pi.registerCommand('add-dir', { description: 'Give the sandbox another file or folder: /add-dir <path> [rw]', handler: async (args, ctx) => shareCommand(args, ctx) });
    pi.registerCommand('voice', { description: 'Start or stop dictation', handler: async (_args, ctx) => toggleDictation(ctx) });
  };
}
