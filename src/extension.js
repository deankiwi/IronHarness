// IronHarness as a pi extension. pi runs on your Mac as usual (your login, model, sessions, keys);
// everything the model does with its tools happens in a Docker sandbox, and whenever it wants more
// than the project folder you get asked, right there in the terminal.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createPolicy, DEFAULT_DENY } from './policy.js';
import { toolsFor } from './home.js';
import { SANDBOXED_TOOLS, piDir, switchedOff, modelSwapped } from './pi.js';
import { create as createProxy, NET_MODES, MAC_MODES } from './proxy.js';
import { createSandbox, imageCreated } from './sandbox.js';
import { serve } from './serve.js';
import { conversations, lookUp } from './history.js';
import { createLatest, findUpdates, summary } from './updates.js';
import { createVoice } from './voice.js';
import { createDictation, replaceBefore } from './dictation.js';
import { createCorrector } from './correct.js';
import { vocabulary, recentMessages } from './vocab.js';
import { holdForAnswers, refusedHint } from './hold.js';
import { checkShare, realPath, within } from './paths.js';
import { unsafeProjectFiles } from './guard.js';
import { createDockerAccess, createKubeAccess, dockerFiles, kubeContexts, kubeFiles } from './cluster.js';

export const TOOLS = SANDBOXED_TOOLS;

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
- Network access goes through a proxy the user controls; the current setting is given below. When they are
  asked about a connection, your command's result is held until they answer, and an [IronHarness] line says
  what they decided.
- localhost is this container, plus any ports on the user's computer listed below, which you use at
  localhost:<port> as normal. To reach any other service there (database, dev server…), run
  "ih-forward <port>" once: it asks the user if needed, then localhost:<port> is that service. Give that
  command no short timeout, because it waits for their answer.
- The user's browser can't reach this container by itself. To let them see a server you run here (a web
  app on port 3000, say), tell them to type "/sandbox serve 3000"; then localhost:3000 on their computer
  shows it. Run long-lived servers in the background (e.g. with nohup … &) so your command returns.
- git hooks (also a core.hooksPath folder such as .husky) and .git/config are read-only (so e.g. "git remote add" and "git push -u" fail). Your commits already carry the user's git
  name and email; don't set an identity. There is no apt or sudo; install tools with npm install -g,
  pip install --user, uv tool install, go install or cargo install (they persist between sessions).
- The user's Docker and Kubernetes are not visible by default. If the task needs them (find a database
  container and its port, read pod status or logs), call request_docker or request_kubernetes: once the user
  agrees, the docker and kubectl commands here work read-only for a limited time (kubectl with the user's
  context names; switch with --context or "kubectl config use-context"). To connect to a port a container
  publishes on the user's computer, run "ih-forward <port>".
- If something is refused, do not look for another route. Say what you needed and why, and let the user decide.
- Do not send the user's files or code anywhere unless they asked for exactly that.
- Do not open .env or other files of secrets unless the task needs it, and don't print what is in them.
`;

// Dialog text can come from the agent (its reason, file names it chose). Control characters could
// repaint the question you are answering.
export const clean = s => String(s).replace(/[\p{Cc}\p{Cf}\u2028\u2029]+/gu, ' ').trim();
const tilde = p => { const h = os.homedir(); return clean(within(p, h) ? '~' + p.slice(h.length) : p); };
// A question can appear while you're typing; ignore Enter for a moment so it isn't answered by accident.
const SETTLE_MS = 700;

const NET_NOTE = {
  off: 'Internet: off. Nothing can be reached and no question is shown to the user.',
  locked: 'Internet: locked to sites the user chose in advance. No question is ever shown to them; if you need another site, ask them to type /sandbox allow <site>.',
  ask: 'Internet: a site the user has not allowed yet raises a question for them.',
  open: 'Internet: any website is reachable.',
};
const MAC_NOTE = {
  off: "Services on the user's computer: off.", listed: "Services on the user's computer: only the ports they opened; no question is shown.",
  ask: "Services on the user's computer: each new port raises a question for them.", all: "Services on the user's computer: every port is open.",
};

export function createExtension({ piSdk, tui, paths, project, repo = null, env = {}, network = {}, args = [], extensions = [] }) {
  const policy = createPolicy(paths, { agent: crypto.randomBytes(3).toString('hex'), project });
  const token = crypto.randomBytes(24).toString('hex');
  const proxy = createProxy({ store: policy, auth: token, settings: network });
  const sandbox = createSandbox({ toolsDir: toolsFor(paths, project), limits: policy.get().limits, env,
    keepDir: path.join(paths.home, 'undone'),
    onRestore: (file, copy) => {
      policy.log({ type: 'restored', path: file, copy });
      const text = `IronHarness put ${clean(file)} back: it changed while the agent was running, in a way that can make your Mac run commands.` +
        (copy ? ` The changed version is in ${clean(copy)}.` : '');
      ui ? ui.ui.notify(text, 'warning') : console.error(`ironharness: ${text}`);
    } });
  // Names dictation should expect, and the opt-in correction of what it heard (see correct.js).
  let current = null; // the session's ctx, with or without a terminal
  const talked = () => recentMessages(current?.sessionManager.getBranch() || []);
  const terms = () => vocabulary({ project, messages: talked().map(m => m.text) });
  const voice = createVoice({ config: () => policy.get().voice, modelsDir: paths.models, vocabulary: terms });
  const correct = createCorrector({
    config: () => policy.get().voice.correct, pi: () => current?.modelRegistry, log: e => policy.log(e),
    context: () => ({ vocabulary: terms(), conversation: talked() }),
  });

  // Survives /new, /resume and /reload: one sandbox for as long as pi is open.
  let ui = null;           // the current session's ctx, when there is a terminal to ask in
  let ready = null;
  let queue = Promise.resolve();
  const refused = new Set(); // paths you said no to, so you aren't asked again and again
  const served = new Map();  // port on your Mac -> what /sandbox serve opened there
  let askedAt = 0;

  const ask = (title, options, opts) => { askedAt = Date.now(); return ui.ui.select(title, options, opts); };

  sandbox.share(project, 'rw');
  for (const s of policy.get().shares[project] || []) {
    try {
      // Only what you actually approved: not wherever that path has since been made to point.
      if (checkShare(s.path, { ironHome: paths.home }).path === s.path) sandbox.share(s.path, s.mode);
    } catch { /* gone or moved */ }
  }

  function start() {
    if (!ready) {
      ready = (async () => {
        await proxy.start();
        sandbox.forward(proxy.openPorts());
        await sandbox.start({ port: proxy.port, token });
        // Access given with ih --docker / --kube applies from the start, without a question.
        const given = (kind, how) => how().catch(e => {
          const text = `${LABEL[kind]} access from the command line failed: ${e.message}`;
          ui ? ui.ui.notify(text, 'error') : console.error(`ironharness: ${text}`);
        });
        if (network.docker !== undefined) await given('docker', () => grant('docker', { minutes: network.docker }));
        if (network.kube !== undefined) await given('kube', async () => grant('kube', { minutes: FOREVER, ...await pickContexts(network.kube) }));
        const { mode, mac, allow, ports } = proxy.state();
        policy.log({ type: 'start', mode, mac, allow, ports, shares: Object.fromEntries(sandbox.mounts) });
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
    const parts = ['⬢ sandboxed', `net ${mode}`, `mac ${mac}`];
    const ports = proxy.openPorts();
    if (ports.length) parts.push(`localhost ${ports.map(p => ':' + p).join(' ')} → Mac`);
    if (served.size) parts.push(`serving ${[...served.values()].map(s => s.macPort === s.port ? ':' + s.port : `:${s.macPort}←:${s.port}`).join(' ')}`);
    if (extra > 0) parts.push(`+${extra} shared`);
    for (const [kind, g] of Object.entries(grants)) parts.push(`${kind === 'docker' ? 'docker' : 'k8s'} read (${g.until ? left(g) : 'session'})`);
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
      // "No" comes first: an Enter pressed without reading gives nothing away.
      const answer = await ask(`Let the agent ${verb} ${tilde(target)}?${note ? `\n${note}` : ''}`,
        want === 'rw' ? [NO, YES, ALWAYS] : [NO, YES, ALWAYS, RW]);
      if (!answer || answer === NO) {
        if (answer === NO) {
          refused.add(`${want}:${target}`);
          ui.ui.notify(`Not shared. To share it after all: /add-dir ${tilde(target)}${want === 'rw' ? ' rw' : ''}`, 'info');
        }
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
    catch (e) {
      policy.log({ type: 'share', path: real, refused: e.message });
      throw new Error(REFUSED(`${e.message}. IronHarness never shares such places: there is no prompt or setting that would allow it.`));
    }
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
      // Keep the end of the output, to notice "connection refused" on a port that isn't forwarded.
      let tail = '';
      const seen = d => { tail = (tail + d.toString()).slice(-20_000); onData?.(d); };
      const result = await holdForAnswers(proxy, () => sandbox.shell(command, cwd, { onData: seen, signal, timeout }), { signal, onData });
      const hint = !signal?.aborted && refusedHint(tail, [...proxy.openPorts(), ...proxy.servicePorts()]);
      if (hint) onData?.(Buffer.from(`\n[IronHarness] ${hint}\n`));
      return result;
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
        const answer = await ask(`Let the agent connect to ${what}?`, [NO, YES, ALWAYS], { signal: gone.signal });
        if (gone.signal.aborted) return;
        if (answer === YES) proxy.decide(id, 'session');
        else if (answer === ALWAYS) {
          try { proxy.decide(id, 'allow'); }
          catch (e) { ui?.ui.notify(`Not saved, allowed for this agent only: ${e.message}`, 'warning'); proxy.decide(id, 'session'); }
        }
        else {
          proxy.decide(id, 'deny', { once: answer !== NO });
          if (answer === NO) ui?.ui.notify(`Blocked for this agent. To be asked again: /sandbox remove ${mac ? port : clean(host)}`, 'info');
        }
      } finally { proxy.off('resolved', onResolved); }
    });
  });

  proxy.on('alert', a => {
    if (!ui) return;
    if (a.kind !== 'upload-budget') return ui.ui.notify(a.message, 'warning');
    inTurn(async () => {
      const MORE = 'Let this agent send up to 20 MB there';
      const answer = await ask(clean(a.message), ['Keep it blocked', MORE]);
      if (answer === MORE) proxy.raiseBudget(a.host, 20 * 1024);
    });
  });

  // Opened ports answer on the sandbox's own localhost, so ordinary docs and defaults work.
  proxy.on('rules', () => {
    sandbox.forward([...proxy.openPorts(), ...proxy.servicePorts()]).catch(() => {});
    footer();
  });

  // ---------- Docker and Kubernetes, read-only, for a while ----------

  const grants = {};          // 'docker' | 'kube' -> { access, until, timer, what }
  const LABEL = { docker: 'Docker', kube: 'Kubernetes' };
  const FOREVER = 0;
  const forwardAll = () => sandbox.forward([...proxy.openPorts(), ...proxy.servicePorts()]);
  const left = g => g.until ? `${Math.max(1, Math.round((g.until - Date.now()) / 60_000))} min left` : 'until you quit';

  async function revoke(kind, why = '') {
    const g = grants[kind];
    if (!g) return false;
    delete grants[kind];
    clearTimeout(g.timer);
    proxy.service(g.access.port, false);
    await g.access.stop().catch(() => {});
    await sandbox.provide(Object.fromEntries(Object.keys(g.files).map(f => [f, null])));
    policy.log({ type: 'access', kind, open: false, why });
    footer();
    if (why) ui?.ui.notify(`${LABEL[kind]} access for the agent ended (${why}).`, 'info');
    return true;
  }

  /** Open read-only access. `minutes` 0 means until you quit. */
  async function grant(kind, { minutes, contexts, current }) {
    await revoke(kind);
    const onRequest = r => policy.log({ type: 'access', kind, ...r });
    const access = kind === 'docker' ? await createDockerAccess({ onRequest }) : await createKubeAccess({ contexts, onRequest });
    const files = kind === 'docker' ? dockerFiles(access.port, access.token) : kubeFiles(access.port, access.token, contexts, current);
    proxy.service(access.port, true);
    await forwardAll();
    await sandbox.provide(files);
    const g = grants[kind] = { access, files, contexts, until: minutes ? Date.now() + minutes * 60_000 : 0, what: contexts?.map(c => c.name) };
    if (minutes) { g.timer = setTimeout(() => revoke(kind, 'time is up'), minutes * 60_000); g.timer.unref?.(); }
    policy.log({ type: 'access', kind, open: true, minutes, contexts: g.what });
    footer();
    return g;
  }

  const DURATIONS = { 'Yes, for 30 minutes': 30, 'Yes, for 2 hours': 120, 'Yes, until you quit': FOREVER };

  /** Ask, then grant. Returns the grant, or null. */
  function askAccess(kind, { contexts, current, reason }) {
    return inTurn(async () => {
      if (grants[kind] && (kind === 'docker' || contexts.every(c => grants.kube.what.includes(c.name)))) return grants[kind];
      if (!ui || refused.has(`access:${kind}`)) return null;
      // Asking for another context keeps the ones already given.
      if (kind === 'kube' && grants.kube) contexts = [...contexts, ...grants.kube.contexts.filter(c => !contexts.some(n => n.name === c.name))];
      const body = kind === 'docker'
        ? 'It can list and inspect containers, images, networks and volumes and read logs (inspect shows containers\' environment, so passwords set there).\nIt cannot start, stop, change or exec into anything.'
        : `Contexts: ${contexts.map(c => clean(c.name)).join(', ')}\nIt can list and read resources and logs, except Secrets. It cannot change anything, exec into pods or port-forward.`;
      const NO = 'No';
      const answer = await ask(`Let the agent read your ${LABEL[kind]}, read-only?\n${body}${reason ? `\nAgent says: "${clean(reason).slice(0, 200)}"` : ''}`, [NO, ...Object.keys(DURATIONS)]);
      if (!answer || answer === NO) {
        if (answer === NO) refused.add(`access:${kind}`);
        policy.log({ type: 'access', kind, refused: true });
        return null;
      }
      return grant(kind, { minutes: DURATIONS[answer], contexts, current });
    });
  }

  /** The contexts named (or all), checked against your kubeconfig. */
  async function pickContexts(names) {
    const { contexts, current } = await kubeContexts();
    if (!contexts.length) throw new Error('There are no contexts in your kubeconfig.');
    const want = (names || []).filter(Boolean);
    const unknown = want.filter(n => !contexts.some(c => c.name === n));
    if (unknown.length) throw new Error(`No such context: ${unknown.join(', ')}. The user's contexts are: ${contexts.map(c => c.name).join(', ')}`);
    return { contexts: want.length ? contexts.filter(c => want.includes(c.name)) : contexts, current };
  }

  function accessNote() {
    const d = grants.docker, k = grants.kube;
    return `- Docker: ${d ? `read-only access (${left(d)}); the docker command works.` : 'no access; ask with request_docker if the task needs it.'}\n` +
      `- Kubernetes: ${k ? `read-only access (${left(k)}) to contexts ${k.what.join(', ')}; kubectl works, Secrets excluded.` : 'no access; ask with request_kubernetes if the task needs it.'}\n`;
  }

  async function accessCommand(kind, arg, ctx) {
    if (arg === 'off') return ctx.ui.notify(await revoke(kind) ? `${LABEL[kind]} access ended.` : `The agent has no ${LABEL[kind]} access.`, 'info');
    try {
      await start();
      const minutes = /^\d+$/.test(arg || '') ? Number(arg) : FOREVER;
      const picked = kind === 'kube' ? await pickContexts(arg && !/^\d+$/.test(arg) ? arg.split(',') : null) : {};
      refused.delete(`access:${kind}`);
      const g = await grant(kind, { minutes, ...picked });
      ctx.ui.notify(`${LABEL[kind]}: read-only for the agent (${left(g)})${g.what ? `, contexts ${g.what.join(', ')}` : ''}. /sandbox ${kind} off to end it.`, 'info');
    } catch (e) { ctx.ui.notify(`${LABEL[kind]}: ${e.message}`, 'error'); }
  }

  // ---------- /sandbox ----------

  const MODE_HELP = {
    off: 'no internet', locked: 'only sites allowed for this agent, never asks',
    ask: 'saved sites pass, anything new asks', open: 'any website',
  };
  const MAC_HELP = { off: 'nothing on your Mac', listed: 'only chosen ports', ask: 'asks for each port', all: 'every port on your Mac' };
  const USAGE = 'Usage: /sandbox [net off|locked|ask|open] [mac off|ask|all|<port>] [allow|block <site> [always]] [remove <site|port>] [serve <port> [mac-port]] [unserve <port>] [docker [minutes|off]] [kube [context,…|minutes|off]]';

  // ---------- /sandbox serve: the sandbox's localhost:<port> on your Mac ----------

  const validPort = n => /^\d+$/.test(n || '') && +n > 0 && +n < 65536;
  const syncServed = () => { proxy.setServed([...served.keys()]); footer(); };

  async function startServing(port, macPort = port) {
    if (served.get(macPort)?.port === port) return ui?.ui.notify(`Already serving: http://localhost:${macPort}`, 'info');
    stopServing(macPort, { quiet: true });
    if (proxy.openPorts().includes(macPort)) {
      return ui?.ui.notify(`Port ${macPort} on your Mac is open to the agent (as its localhost:${macPort}), so it can't also lead back in. First: /sandbox remove ${macPort}, or use another Mac port: /sandbox serve ${port} <mac-port>`, 'warning');
    }
    try {
      served.set(macPort, await serve({ port, macPort, open: () => sandbox.pipe(port) }));
    } catch (e) {
      const why = e.code === 'EADDRINUSE' ? `something on your Mac already uses port ${macPort}. Pick another: /sandbox serve ${port} <mac-port>` : e.message;
      return ui?.ui.notify(`Could not serve port ${port}: ${why}`, 'error');
    }
    policy.log({ type: 'serve', port, macPort });
    syncServed();
    ui?.ui.notify(`http://localhost:${macPort} on your Mac now shows localhost:${port} in the sandbox, until you quit or /sandbox unserve ${macPort}. ` +
      'Pages you open there run in your browser, outside the sandbox.', 'info');
  }
  function stopServing(macPort, { quiet = false } = {}) {
    const s = served.get(macPort);
    if (!s) return quiet || ui?.ui.notify(`Nothing is served on port ${macPort}.`, 'warning');
    s.close();
    served.delete(macPort);
    policy.log({ type: 'unserve', port: s.port, macPort });
    syncServed();
    if (!quiet) ui?.ui.notify(`Stopped serving http://localhost:${macPort}`, 'info');
  }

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
    else if (verb === 'serve' && validPort(arg) && (!extra || validPort(extra))) startServing(+arg, +(extra || arg));
    else if (verb === 'unserve' && validPort(arg)) stopServing(+arg);
    else if (verb === 'docker' || verb === 'kube') accessCommand(verb, arg, ui);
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
      for (const [kind, g] of Object.entries(grants)) items.push([`${LABEL[kind]}: read-only (${left(g)}) — end it`, () => revoke(kind)]);
      for (const s of served.values()) items.push([`Serving: localhost:${s.macPort} on your Mac → sandbox :${s.port} — stop`, () => stopServing(s.macPort)]);
      items.push(['Open a sandbox port in your browser…', async () => {
        const [port, macPort = port] = ((await ctx.ui.input('Port in the sandbox (and, if different, the port to use on your Mac)', '3000'))?.trim() || '').split(/\s+/);
        if (validPort(port) && validPort(macPort)) await startServing(+port, +macPort);
        else if (port) ctx.ui.notify('That is not a port number.', 'warning');
      }]);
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

  let dictation = null;

  // pi's own editor, with hold-space-to-talk in front of it. Only keys meant for the prompt arrive
  // here, so a space pressed in a question or a menu never starts the microphone.
  function promptEditor(ctx, ...args) {
    class Prompt extends piSdk.CustomEditor {
      wantsKeyRelease = true;
      handleInput(data) {
        if (data.includes('\x1b[200~')) return super.handleInput(data); // pasted text is never a key held down
        this.talk.input(data);
      }
    }
    const editor = new Prompt(...args, { embedWorkingStatus: true });
    const redraw = () => args[0].requestRender();
    const type = data => { piSdk.CustomEditor.prototype.handleInput.call(editor, data); redraw(); };
    dictation?.cancel();
    dictation = editor.talk = createDictation({
      voice, keys: tui, correct,
      editor: {
        type,
        insert: text => { editor.insertTextAtCursor(text); redraw(); },
        undo: () => { editor.undo(); redraw(); },
        getText: () => editor.getText(),
        mark: () => JSON.stringify([editor.getText(), editor.getCursor()]),
        replaceBefore: (old, next) => { const done = replaceBefore(editor, old, next); redraw(); return done; },
        textBeforeCursor: () => { const { line, col } = editor.getCursor(); return editor.getLines()[line].slice(0, col); },
      },
      status: text => ctx.ui.setWidget('ih-voice', text ? [text] : undefined),
      notify: (text, level) => ctx.ui.notify(text, level),
    });
    return editor;
  }

  // ---------- updates ----------

  // At most once a day it asks npm and PyPI; otherwise it answers from what it remembers.
  async function tellUpdates() {
    if (!policy.get().updates || process.env.PI_OFFLINE) return;
    const line = summary(await findUpdates({
      latest: createLatest({ cacheFile: path.join(paths.home, 'updates.json') }),
      piVersion: piSdk.VERSION, projects: { here: toolsFor(paths, project) }, imageCreated: await imageCreated(),
    }));
    if (line) ui?.ui.notify(line, 'info');
  }

  // ---------- wiring ----------

  return function ironharness(pi) {
    const wrap = (create, operations, extra = {}) => {
      const base = create(project, { operations, ...extra });
      // pi previews an edit by reading the file on your Mac, before anyone has been asked about it.
      // Telling the renderer the arguments are still arriving skips that; the diff shows once it's done.
      const renderCall = base.name === 'edit' && base.renderCall
        ? { renderCall: (args, theme, context) => base.renderCall(args, theme, { ...context, argsComplete: false }) } : {};
      pi.registerTool({ ...base, ...renderCall, execute: (id, params, signal, onUpdate, ctx) =>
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

    pi.registerTool({
      name: 'request_docker',
      label: 'Request Docker access',
      description: "Ask the user for read-only access to their Docker (containers, images, networks, volumes, logs), for example to find a database container and the port it publishes. Afterwards the docker command works in bash for a limited time; it cannot change anything.",
      parameters: { type: 'object', properties: { reason: { type: 'string', description: 'One short sentence shown to the user' } } },
      async execute(_id, params) {
        await start();
        const g = await askAccess('docker', { reason: params.reason });
        if (!g) throw new Error(REFUSED('The user has not given Docker access.'));
        return { content: [{ type: 'text', text: `Docker is readable now (${left(g)}): use docker ps, docker inspect, docker logs and so on in bash. Changes are refused. ` +
          'A port a container publishes (e.g. 0.0.0.0:54322->5432/tcp) is on the user\'s computer: run "ih-forward 54322", then connect to localhost:54322.' }], details: {} };
      },
    });

    pi.registerTool({
      name: 'request_kubernetes',
      label: 'Request Kubernetes access',
      description: "Ask the user for read-only access to their Kubernetes clusters (the contexts in their kubeconfig). Afterwards kubectl works in bash for a limited time: get, describe, logs, events. Secrets, exec, port-forward and any change are refused. Leave contexts out to ask for all of them.",
      parameters: { type: 'object', properties: {
        contexts: { type: 'array', items: { type: 'string' }, description: 'Context names, if you know which you need' },
        reason: { type: 'string', description: 'One short sentence shown to the user' },
      } },
      async execute(_id, params) {
        await start();
        const picked = await pickContexts(params.contexts);
        const g = await askAccess('kube', { ...picked, reason: params.reason });
        if (!g) throw new Error(REFUSED('The user has not given Kubernetes access.'));
        return { content: [{ type: 'text', text: `kubectl works now, read-only (${left(g)}). Contexts: ${g.what.join(', ')}; ` +
          `current: ${JSON.parse(g.files['.kube/config'])['current-context']}. Switch with --context <name> or kubectl config use-context <name>. Secrets, exec and port-forward are refused.` }], details: {} };
      },
    });

    if (policy.get().history) pi.registerTool({
      name: 'history',
      label: 'Past conversations',
      description: 'Look up what was said in earlier conversations about this project. Search with a few words in "query", then open a match with "session" and "from". No arguments lists recent conversations. Answers are short.',
      parameters: { type: 'object', properties: {
        query: { type: 'string', description: 'A few words to search for' },
        session: { type: 'string', description: 'Conversation id from an earlier answer' },
        from: { type: 'number', description: 'Message number to start at, with session' },
      } },
      async execute(_id, params, _signal, _onUpdate, ctx) {
        const all = conversations(ctx.sessionManager.getSessionDir(), { project: ctx.cwd, current: ctx.sessionManager.getSessionId() });
        return { content: [{ type: 'text', text: lookUp(all, params) }], details: {} };
      },
    });

    // What was run and touched, even in sessions pi doesn't save. File contents are left out.
    pi.on('tool_call', event => {
      const { command, path: file } = event.input || {};
      policy.log({ type: 'tool', tool: event.toolName, ...(command !== undefined ? { command: String(command).slice(0, 2000) } : {}), ...(file !== undefined ? { path: String(file) } : {}) });
      // Whatever else gets switched on (a flag, a plugin), only these run: the rest act on your Mac.
      if (!SANDBOXED_TOOLS.includes(event.toolName)) return { block: true, reason: REFUSED(`IronHarness only runs its sandboxed tools; ${event.toolName} is not one.`) };
    });

    // `!command` typed by you runs in the sandbox too, so what you see matches what the agent sees.
    pi.on('user_bash', () => ({ operations: bashOps }));

    pi.on('before_agent_start', async event => {
      const ports = proxy.openPorts();
      // Earlier conversations are never loaded in advance, only looked up.
      const past = policy.get().history ? '- Earlier conversations are not loaded. Only when the user refers to one, look it up with the history tool.\n' : '';
      let opened = ports.length ? `\nOn the user's computer, reachable right now: ${ports.map(p => `localhost:${p}`).join(', ')}\n` : '';
      const { mode, mac } = proxy.state();
      if (served.size) opened += `\nThe user is viewing these ports of this container in their own browser: ${[...served.values()].map(s => `localhost:${s.port}` + (s.macPort === s.port ? '' : ` (as localhost:${s.macPort} on their computer)`)).join(', ')}. A server you run there on 127.0.0.1 is enough.\n`;
      return { systemPrompt: `${event.systemPrompt}\n${SANDBOX_NOTES}${past}\nRight now:\n- ${NET_NOTE[mode]}\n- ${MAC_NOTE[mac]}\n${accessNote()}${opened}` };
    });

    pi.on('session_start', async (_event, ctx) => {
      ui = ctx.hasUI ? ctx : null;
      current = ctx;
      // A resumed session can belong to another folder, whose instructions pi reads too.
      const unsafe = unsafeProjectFiles(project, repo) || (ctx.cwd !== project && fs.existsSync(ctx.cwd) ? unsafeProjectFiles(realPath(ctx.cwd)) : null);
      if (unsafe) { ctx.ui.notify(unsafe, 'error'); console.error(`ironharness: ${unsafe}`); process.exit(1); }
      // Warm the sandbox up without holding the prompt back. `ui` is null again if the session has ended.
      start().then(offerRepo).catch(e => ui?.ui.notify(`Sandbox failed to start: ${e.message}`, 'error'));
      footer();
      const swapped = modelSwapped(ctx.model, args);
      if (swapped) ui ? ctx.ui.notify(swapped, 'warning') : console.error(`ironharness: ${swapped}`);
      if (!ui) return;
      if (_event.reason === 'startup') tellUpdates().catch(() => {});
      const off = _event.reason === 'startup' ? switchedOff(piDir(), extensions) : [];
      if (off.length) ctx.ui.notify(`Off inside ih: ${off.join(', ')} from your pi setup (they would run outside the sandbox). See README, "Plugins".`, 'info');
      if (correct.enabled()) {
        const talk = policy.get().voice.correct.conversation === false ? '' : ' and recent messages';
        ui.ui.notify(`Dictation correction is on: what you dictate, names of files here${talk} are sent to ${correct.destination()}. To turn it off, remove voice.correct from ${tilde(paths.policy)}.`, 'warning');
      }
      ui.ui.setEditorComponent((...args) => promptEditor(ctx, ...args));
      ui.ui.onTerminalInput(data => {
        if (tui.isKeyRelease(data)) return;
        if (Date.now() - askedAt < SETTLE_MS && tui.matchesKey(data, 'enter')) return { consume: true };
      });
    });

    pi.on('session_shutdown', async event => {
      dictation?.cancel();
      ui = null;
      if (event.reason !== 'quit') return;
      await ready?.catch(() => {}); // don't tear down half-started containers
      for (const s of served.values()) s.close();
      served.clear();
      for (const kind of Object.keys(grants)) await revoke(kind);
      await sandbox.stop();
      await proxy.stop();
      ready = null;
    });

    pi.registerCommand('sandbox', {
      description: 'What this agent can reach: internet, your Mac, sites, shared folders; serve <port> to open the sandbox\'s localhost:<port> in your browser',
      handler: async (args, ctx) => {
        const words = args.trim().split(/\s+/).filter(Boolean);
        if (!words.length) return menu(ctx);
        if (!networkCommand(words)) ctx.ui.notify(USAGE, 'warning');
      },
    });
    pi.registerCommand('add-dir', { description: 'Give the sandbox another file or folder: /add-dir <path> [rw]', handler: async (args, ctx) => shareCommand(args, ctx) });
  };
}
