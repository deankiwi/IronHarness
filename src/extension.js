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
import { create as createProxy, isMacName, NET_MODES, MAC_MODES } from './proxy.js';
import { createSandbox, imageCreated } from './sandbox.js';
import { CERT_ENV, CERT_FILE, certBundle } from './certs.js';
import { serve } from './serve.js';
import { conversations, lookUp } from './history.js';
import { createLatest, findUpdates, summary } from './updates.js';
import { ownVersion } from './selfupdate.js';
import { createVoice } from './voice.js';
import { createDictation, replaceBefore } from './dictation.js';
import { createCorrector } from './correct.js';
import { vocabulary, recentMessages } from './vocab.js';
import { holdForAnswers, refusedHint, unseenHint } from './hold.js';
import { checkShare, cleanPath, realPath, unseenPaths, within } from './paths.js';
import { listening, mentionedPaths, mentionedSites } from './mentions.js';
import { unsafeProjectFiles } from './guard.js';
import { createDockerAccess, createKubeAccess, dockerFiles, kubeContexts, kubeFiles } from './cluster.js';
import { createServers, installFlow, removeServer, secretFlow, changedSources, toContent, toolName, readOnly, showArgs, summaryOf, MODES as MCP_MODES, MODE_HELP as MCP_HELP } from './mcp.js';
import { piCompletions, word } from './complete.js';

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
- Nothing else on the Mac is visible, and bash can't tell "not shared" from "doesn't exist": both say "No such
  file or directory", and folders above the project look almost empty. So when the user names a path outside
  the project, don't look for it with ls, cat or find. Call read on the file, or request_access on the folder
  before using bash on it. Those check the Mac itself and ask the user for you; don't ask in chat first.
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
- A Python .venv in the project was made on the Mac and can't run here. Leave it alone and make your own:
  "uv sync" and "uv run" already use a separate one (/ih/tools/venv, which persists); otherwise
  "uv venv /ih/tools/venv" and "VIRTUAL_ENV=/ih/tools/venv uv pip install …". If a private package can't be
  installed, look for it in the Mac's .venv/lib/python*/site-packages: if it is plain Python (no .so files),
  copy that package's folder into your venv's site-packages. So don't give up on running the code for this.
- If the user runs the app on their computer, test it yourself: "ih-forward <port>", then curl
  localhost:<port>. Don't hand them curl commands to run.
- The user's Docker and Kubernetes are not visible by default. If the task needs them (find a database
  container and its port, read pod status or logs), call request_docker or request_kubernetes: once the user
  agrees, the docker and kubectl commands here work read-only for a limited time (kubectl with the user's
  context names; switch with --context or "kubectl config use-context"). To connect to a port a container
  publishes on the user's computer, run "ih-forward <port>".
- MCP tools (named mcp__<server>__<tool>) reach the user's own services through servers that run on their
  computer, not here. The user may be asked before each call, so call one only when the task needs it, and
  ask for just what you need. If the user wants an MCP server you wrote installed, test it here first, then
  tell them to type "/mcp install" in this folder. Mark tools that only read with annotations
  { readOnlyHint: true }; every other tool always needs the user's OK per call. Never hard-code tokens: the
  server reads them from environment variables, which the user fills in when installing it.
- If a site's certificate isn't trusted, don't switch the check off (curl --insecure, verify=False and the like).
  Tell the user which site and which issuer. The certificates their Mac trusts are already trusted here.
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
  // Work's internal sites are signed by certificates your company put on this Mac.
  const certs = certBundle({ files: policy.get().network.ca_certs });
  const sandbox = createSandbox({ toolsDir: toolsFor(paths, project), limits: policy.get().limits, env: certs.pem ? { ...env, ...CERT_ENV } : env,
    keepDir: path.join(paths.home, 'undone'),
    onRestore: (file, copy) => {
      policy.log({ type: 'restored', path: file, copy });
      const text = `IronHarness put ${clean(file)} back: it changed while the agent was running, in a way that can make your Mac run commands.` +
        (copy ? ` The changed version is in ${clean(copy)}.` : '');
      ui ? ui.ui.notify(text, 'warning') : console.error(`ironharness: ${text}`);
    },
    onStray: p => {
      policy.log({ type: 'share', path: p, mode: 'off', why: 'moved or replaced by a link' });
      const text = `${tilde(p)} is no longer shared: it was moved or replaced by a link while the agent was running.`;
      ui ? ui.ui.notify(text, 'warning') : console.error(`ironharness: ${text}`);
      footer();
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
  const skipped = new Set(); // named in a message and passed over with "No to all": only the agent needing it asks again
  const refused = new Set(); // paths you said no to, so you aren't asked again and again
  const served = new Map();  // port on your Mac -> what /sandbox serve opened there
  let askedAt = 0;

  const ask = (title, options, opts) => { askedAt = Date.now(); return ui.ui.select(title, options, opts); };

  // MCP servers you installed: they run on your Mac; the agent gets their tools (see mcp.js).
  const servers = createServers({ root: paths.mcp, config: () => policy.get().mcp, log: e => policy.log(e) });
  const mcpTools = new Map(); // pi tool name -> { server, tool }
  const mcpTrusted = new Set(); // "server/tool" you said not to ask about again, until you quit
  let piApi = null;
  let connecting = Promise.resolve();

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
        if (certs.pem) await sandbox.provide({ [CERT_FILE]: certs.pem });
        if (certs.failed.length) ui?.ui.notify(`Can't read these certificates from network.ca_certs: ${certs.failed.map(tilde).join(', ')}`, 'warning');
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
    const on = [...new Set([...mcpTools.values()].map(t => t.server))];
    if (on.length) parts.push(`mcp ${on.join(' ')}`);
    const { guarded } = proxy.state();
    if (guarded) parts.push(`read ${guarded}: new sites ask`);
    const wideOpen = mode === 'open' || mac === 'all' || !!guarded;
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

  /** Ask to mount `target` (an existing, vetted host path). Returns true once it is available, or `noToAll` if you picked that extra answer. */
  function askShare(target, want, note, noToAll) {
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
        [NO, YES, ALWAYS, ...(want === 'rw' ? [] : [RW]), ...(noToAll ? [noToAll] : [])]);
      if (noToAll && answer === noToAll) return noToAll;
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

  /** What to tell the agent about a path that isn't on the Mac at all, so there was nothing to ask you. */
  function notOnMac(p) {
    let near = path.dirname(p);
    while (near !== path.dirname(near) && !fs.existsSync(near)) near = path.dirname(near);
    let next = 'Ask the user for the right path.';
    try {
      near = checkShare(near, { ironHome: paths.home }).path;
      next = `The nearest folder that does exist is ${near}. ` + (sandbox.modeOf(near) ? 'It is shared, so look there for a similar name.'
        : 'The name may be slightly different: call request_access on that folder to look inside, or ask the user for the right path.');
    } catch { /* not a place that can be shared, so not one to point at */ }
    return `${p} does not exist on the user's Mac (checked there, not just in this sandbox), so this is not about access and they were not asked. ${next}`;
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
    if (head === '/') return full;
    if (tail && want === 'ro') throw new Error(`ENOENT: ${notOnMac(full)}`);
    let target;
    try { target = checkShare(real, { ironHome: paths.home }).path; }
    catch (e) {
      policy.log({ type: 'share', path: real, refused: e.message });
      throw new Error(REFUSED(`${e.message}. IronHarness never shares such places: there is no prompt or setting that would allow it.`));
    }
    if (!await askShare(target, want)) throw new Error(REFUSED(`The user has not given ${want === 'rw' ? 'write' : 'read'} access to ${target}.`));
    return full;
  }

  /** You named folders or sites in a message: ask about the ones the agent can't reach, before it starts. */
  async function askEarly(text, cwd) {
    if (!ui || !policy.get().ask_early) return;
    const { found, missing } = mentionedPaths(text, { cwd });
    if (missing.length) ui.ui.notify(`Not on this Mac: ${missing.slice(0, 3).map(tilde).join(', ')}${missing.length > 3 ? ` and ${missing.length - 3} more` : ''}. Check the path?`, 'warning');

    const wanted = new Map(); // what -> how to ask about it, given a "No to all" answer to offer
    for (const p of found) {
      let target;
      try { target = checkShare(p, { ironHome: paths.home }).path; } catch { continue; } // never shared, so nothing to ask
      if (sandbox.modeOf(target) || refused.has(`ro:${target}`)) continue;
      wanted.set(target, noToAll => askShare(target, 'ro', "You mentioned it, and the agent can't see it yet.", noToAll));
    }
    for (const { host, port } of mentionedSites(text)) {
      if (!proxy.wouldAsk(host, port)) continue;
      const mac = isMacName(host);
      // Nothing there on the Mac: it may well be a server the agent is to run in the sandbox.
      if (mac && !await listening(port)) continue;
      wanted.set(mac ? `mac:${port}` : host, noToAll => askSite({ host, port, mac }, noToAll));
    }
    const todo = [...wanted].filter(([what]) => !skipped.has(what));
    for (const [i, [, question]] of todo.entries()) {
      const left = todo.length - i;
      const noToAll = left > 1 ? `No to all ${left} (you're asked again if the agent needs one)` : null;
      const answer = await question(noToAll);
      if (noToAll && answer === noToAll) {
        for (const [what] of todo.slice(i)) skipped.add(what);
        return;
      }
    }
  }

  /** Ask about a site, or a port on your Mac, that you named. Returns `noToAll` if you picked that. */
  function askSite({ host, port, mac }, noToAll) {
    return inTurn(async () => {
      if (!ui || !proxy.wouldAsk(host, port)) return;
      const target = mac ? `mac:${port}` : host;
      const NO = 'No', YES = 'Yes, this agent until you quit', ALWAYS = 'Yes, every agent from now on';
      const { guarded } = proxy.state();
      const careful = guarded && !mac;
      const note = careful ? `This agent has read data from ${clean(guarded)}, which you marked sensitive: anything sent there could include it.` : 'You mentioned it in your message.';
      const answer = await ask(`Let the agent connect to ${mac ? `port ${port} on your Mac` : clean(host)}?\n${note}`,
        [NO, YES, ...(careful ? [] : [ALWAYS]), ...(noToAll ? [noToAll] : [])]);
      if (noToAll && answer === noToAll) return noToAll;
      if (answer === NO) {
        proxy.set(target, 'block');
        ui?.ui.notify(`Blocked for this agent. To be asked again: /sandbox remove ${mac ? port : clean(host)}`, 'info');
      } else if (answer) proxy.set(target, 'allow', { always: answer === ALWAYS });
      footer();
    });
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
      const hints = signal?.aborted ? [] : [
        refusedHint(tail, [...proxy.openPorts(), ...proxy.servicePorts()]),
        unseenHint(unseenPaths(command, { mounts: [...sandbox.mounts.keys()], cwd, failed: /No such file or directory|ENOENT/.test(tail) })),
      ].filter(Boolean);
      if (hints.length) onData?.(Buffer.from(`\n[IronHarness] ${hints.join('\n[IronHarness] ')}\n`));
      return result;
    },
  };

  // ---------- network ----------

  proxy.on('pending', ({ id, host, port, mac, lan }) => {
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
      // After sensitive data came in, a yes is only for now: a saved site would stay open to the next one too.
      const { guarded } = proxy.state();
      const note = guarded && !mac ? `\nThis agent has read data from ${clean(guarded)}, which you marked sensitive: anything sent there could include it.` : '';
      try {
        const question = lan ? `${clean(host)} is on your private network (${lan}), such as your work's internal sites. Let the agent connect?` : `Let the agent connect to ${what}?`;
        const answer = await ask(`${question}${note}`, note ? [NO, YES] : [NO, YES, ALWAYS], { signal: gone.signal });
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

  // ---------- MCP servers ----------

  /** Start a server you installed and give the agent the tools you turned on. */
  async function connectServer(name) {
    const { tools } = await servers.connect(name);
    const cfg = policy.get().mcp[name];
    if (!cfg || !piApi) return tools;
    const names = [];
    for (const t of tools.filter(t => (cfg.tools || []).includes(t.name))) {
      const id = toolName(name, t.name);
      names.push(id);
      if (mcpTools.get(id)?.tool === t) continue;
      mcpTools.set(id, { server: name, tool: t });
      piApi.registerTool({
        name: id,
        label: `${name}: ${t.name}`,
        description: `${t.description || t.name}\n(MCP server "${name}" on the user's computer. ${readOnly(t) ? 'Reads only.' : 'Can change things: the user is asked every time.'})`,
        parameters: t.inputSchema?.type === 'object' ? (({ $schema, ...schema }) => schema)(t.inputSchema) : { type: 'object', properties: {} },
        execute: (_id, params, signal) => callTool(name, t, params, signal),
      });
    }
    piApi.setActiveTools([...new Set([...piApi.getActiveTools(), ...names])]);
    const unseen = tools.filter(t => !(cfg.tools || []).includes(t.name) && !(cfg.off || []).includes(t.name));
    if (unseen.length) ui?.ui.notify(`${name} now offers tools you haven't seen (${unseen.map(t => t.name).slice(0, 5).join(', ')}). To review them: /mcp update ${name}`, 'info');
    footer();
    return tools;
  }

  /** Take a server's tools away from the agent (and stop it, unless `keep`). */
  async function disconnectServer(name, { keep = false } = {}) {
    const ids = [...mcpTools].filter(([, t]) => t.server === name).map(([id]) => id);
    for (const id of ids) mcpTools.delete(id);
    if (piApi && ids.length) piApi.setActiveTools(piApi.getActiveTools().filter(n => !ids.includes(n)));
    if (!keep) await servers.close(name);
    footer();
  }

  async function approveCall(name, cfg, tool, params) {
    const changes = !readOnly(tool);
    const key = `${name}/${tool.name}`;
    const quiet = !changes && (cfg.mode !== 'ask' || mcpTrusted.has(key));
    const brief = () => Object.entries(params || {}).slice(0, 3).map(([k, v]) => `${clean(k)}: ${clean(typeof v === 'string' ? v : JSON.stringify(v)).slice(0, 40)}`).join(', ');
    if (quiet) { if (cfg.mode === 'tell') ui?.ui.notify(`${name}: ${tool.name}${brief() ? ` (${brief()})` : ''}`, 'info'); return; }
    if (!ui) throw new Error(REFUSED(`Using ${name}'s ${tool.name} needs the user's OK, and there is no one to ask in this mode.`));
    return inTurn(async () => {
      const YES = 'Yes', AGAIN = `Yes, and don't ask again for ${tool.name} until you quit`;
      const args = showArgs(params, clean);
      const sens = cfg.sensitive && proxy.state().guarded !== name ? `\n${name} is marked sensitive: afterwards, new outside sites ask first.` : '';
      const answer = await ask(`Let the agent use ${name}: ${clean(tool.name)}?${changes ? ' It can change things.' : ''}${args ? `\n${args}` : ''}${sens}`, changes ? [NO_MCP, YES] : [NO_MCP, YES, AGAIN]);
      if (answer === AGAIN) mcpTrusted.add(key);
      if (answer !== YES && answer !== AGAIN) {
        policy.log({ type: 'mcp', server: name, tool: tool.name, refused: true });
        throw new Error(REFUSED(`The user said no to ${name}'s ${tool.name}${answer === undefined ? '' : ' this time'}.`));
      }
    });
  }
  const NO_MCP = 'No';

  async function callTool(name, tool, params, signal) {
    const cfg = policy.get().mcp[name];
    if (!cfg || !(cfg.tools || []).includes(tool.name) || !mcpTools.has(toolName(name, tool.name))) throw new Error(REFUSED(`${name}'s ${tool.name} is turned off.`));
    await approveCall(name, cfg, tool, params);
    policy.log({ type: 'mcp', server: name, tool: tool.name, args: JSON.stringify(params ?? {}).slice(0, 2000) });
    let result;
    try { result = await servers.call(name, tool.name, params, { signal }); }
    finally {
      // Even a failed call can carry some of the data back.
      if (cfg.sensitive) { proxy.guard(name); footer(); }
    }
    const content = toContent(result);
    if (result?.isError) throw new Error(content.map(c => c.text || '').join('\n'));
    return { content, details: {} };
  }

  async function connectAll() {
    for (const name of Object.keys(policy.get().mcp)) {
      await connectServer(name).catch(e => ui?.ui.notify(`MCP server ${name} didn't start: ${e.message}`, 'warning'));
    }
  }

  // Hidden typing, for tokens: pi's own input box shows what you type.
  function secretInput(ctx, title) {
    return ctx.ui.custom((screen, theme, _keys, done) => {
      let value = '';
      return {
        render(width) {
          const fit = s => tui.truncateToWidth(s, Math.max(10, width));
          return [...title.split('\n').map(l => fit(theme.fg('accent', l))), fit(`  ${'•'.repeat(Math.min(value.length, 40))}▏`), fit(theme.fg('dim', '  Enter to save · Esc to cancel'))];
        },
        handleInput(data) {
          if (tui.isKeyRelease?.(data)) return;
          if (tui.matchesKey(data, 'enter')) return done(value);
          if (tui.matchesKey(data, 'escape')) return done(undefined);
          if (tui.matchesKey(data, 'backspace')) { value = value.slice(0, -1); return screen.requestRender(); }
          const pasted = /\x1b\[200~([\s\S]*?)\x1b\[201~/.exec(data)?.[1];
          const typed = pasted ?? tui.decodePrintableKey?.(data) ?? (/^[^\x00-\x1f\x7f]+$/.test(data) ? data : null);
          if (typed) { value += typed.replace(/[\r\n]/g, ''); screen.requestRender(); }
        },
        invalidate() {},
      };
    });
  }

  const dialogs = ctx => ({
    select: (title, options) => { askedAt = Date.now(); return ctx.ui.select(title, options); },
    input: (title, placeholder) => ctx.ui.input(title, placeholder),
    secret: title => secretInput(ctx, title),
    show: (title, text) => ctx.ui.editor(`${title} (read, then close with Esc)`, text),
    notify: (text, level) => ctx.ui.notify(text, level),
  });

  const MCP_USAGE = 'Usage: /mcp [install [folder]] [update|remove|restart <server>] [ask|tell|allow <server>] [sensitive <server> on|off] [secret <server> <VARIABLE>]';

  async function mcpCommand(words, ctx) {
    const [verb, name, extra] = words;
    const all = policy.get().mcp;
    const need = () => { if (!all[name]) throw new Error(name ? `There is no MCP server called ${name}. Installed: ${Object.keys(all).join(', ') || 'none'}` : MCP_USAGE); };
    const set = fn => policy.update(p => fn(p.mcp[name]));
    if (verb === 'install' || verb === 'update') {
      if (verb === 'update') need();
      const arg = words.slice(1).join(' ');
      const url = verb === 'install' && /^https?:\/\//.test(arg) ? arg : null;
      const from = verb === 'install' && !url ? (arg ? checkShare(arg, { cwd: ctx.cwd, ironHome: paths.home }).path : ctx.cwd) : undefined;
      if (from && !fs.existsSync(path.join(from, 'package.json')) && !fs.readdirSync(from).some(f => /\.(py|m?js|ts|go)$|^(pyproject\.toml|go\.mod)$/.test(f))) {
        return ctx.ui.notify(`${tilde(from)} doesn't look like an MCP server (no package.json or code at its top). Give the server's folder: /mcp install <folder>`, 'warning');
      }
      if (verb === 'update') await disconnectServer(name);
      const done = await installFlow({ ui: dialogs(ctx), policy, root: paths.mcp, from, url, name: verb === 'update' ? name : undefined,
        update: verb === 'update', connect: async n => (await servers.connect(n)).tools });
      if (done || verb === 'update') {
        const n = done?.name || name;
        await disconnectServer(n, { keep: true });
        await connectServer(n).catch(e => ctx.ui.notify(`${n}: ${e.message}`, 'warning'));
      }
      return;
    }
    if (verb === 'remove') {
      need();
      if (await ctx.ui.select(`Remove ${name}? Its installed copy and its secrets in the Keychain are deleted. ${all[name].source ? `The original in ${tilde(all[name].source)} stays.` : ''}`, ['No', 'Yes, remove it']) !== 'Yes, remove it') return;
      await disconnectServer(name);
      removeServer({ policy, root: paths.mcp, name });
      return ctx.ui.notify(`${name} removed.`, 'info');
    }
    if (verb === 'restart') { need(); await disconnectServer(name); await connectServer(name); return ctx.ui.notify(`${name} restarted.`, 'info'); }
    if (MCP_MODES.includes(verb)) { need(); set(c => { c.mode = verb; }); return ctx.ui.notify(`${name}: ${MCP_HELP[verb]}.`, 'info'); }
    if (verb === 'sensitive' && ['on', 'off'].includes(extra)) { need(); set(c => { c.sensitive = extra === 'on'; }); return ctx.ui.notify(`${name}: ${extra === 'on' ? 'sensitive' : 'not sensitive'}.`, 'info'); }
    if (verb === 'secret') { need(); await secretFlow({ ui: dialogs(ctx), policy, name, variable: extra }); await disconnectServer(name); await connectServer(name).catch(e => ctx.ui.notify(`${name}: ${e.message}`, 'warning')); return; }
    ctx.ui.notify(MCP_USAGE, 'warning');
  }

  async function mcpMenu(ctx) {
    for (;;) {
      const all = policy.get().mcp;
      const items = Object.entries(all).map(([n, c]) => [`${summaryOf(n, c)}${servers.running().includes(n) ? '' : ' (not running)'} — change`, () => serverMenu(ctx, n)]);
      items.push([`Install a server from ${tilde(ctx.cwd)}`, () => mcpCommand(['install'], ctx)]);
      items.push(['Install a server from another folder, or a URL…', async () => { const f = (await ctx.ui.input('Folder of the server, or the URL of a hosted one', '~/code/my-mcp-server'))?.trim(); if (f) await mcpCommand(['install', f], ctx); }]);
      items.push(['Done', null]);
      const picked = await ctx.ui.select(Object.keys(all).length ? 'MCP servers (they run on your Mac; the agent gets their tools)' : 'No MCP servers yet. One you or the agent wrote can be installed from its folder.', items.map(i => i[0]));
      const action = items.find(i => i[0] === picked)?.[1];
      if (!action) return;
      try { await action(); } catch (e) { ctx.ui.notify(e.message, 'error'); }
    }
  }

  async function serverMenu(ctx, name) {
    const c = policy.get().mcp[name];
    if (!c) return;
    const items = [
      ...MCP_MODES.filter(m => m !== c.mode).map(m => [`${m[0].toUpperCase() + m.slice(1)}: ${MCP_HELP[m]}`, () => mcpCommand([m, name], ctx)]),
      [c.sensitive ? 'Not sensitive: new sites after it are treated as usual' : 'Sensitive: after it, new outside sites ask first', () => mcpCommand(['sensitive', name, c.sensitive ? 'off' : 'on'], ctx)],
      [`Turn tools on or off (${(c.tools || []).length} on)`, () => toolsMenu(ctx, name)],
      ...(c.source ? [[`Update from ${tilde(c.source)}`, () => mcpCommand(['update', name], ctx)]] : []),
      ['Set a secret (token, password)…', async () => { const v = (await ctx.ui.input('Name of the environment variable', (c.secrets || [])[0] || 'API_TOKEN'))?.trim(); if (v) await mcpCommand(['secret', name, v], ctx); }],
      ['Restart it', () => mcpCommand(['restart', name], ctx)],
      ['Remove it', () => mcpCommand(['remove', name], ctx)],
      ['Back', null],
    ];
    const picked = await ctx.ui.select(summaryOf(name, c), items.map(i => i[0]));
    await items.find(i => i[0] === picked)?.[1]?.();
  }

  async function toolsMenu(ctx, name) {
    let tools;
    try { tools = (await servers.connect(name)).tools; } catch (e) { return ctx.ui.notify(`${name}: ${e.message}`, 'error'); }
    for (;;) {
      const c = policy.get().mcp[name];
      const items = tools.map(t => [`${(c.tools || []).includes(t.name) ? '[on] ' : '[off]'} ${t.name}${readOnly(t) ? ' (read-only)' : ''}`, t.name]);
      items.push(['Done', null]);
      const picked = await ctx.ui.select(`${name}: pick a tool to switch it on or off`, items.map(i => i[0]));
      const t = items.find(i => i[0] === picked)?.[1];
      if (!t) break;
      policy.update(p => {
        const s = p.mcp[name], on = (s.tools || []).includes(t);
        s.tools = on ? s.tools.filter(x => x !== t) : [...(s.tools || []), t];
        s.off = on ? [...new Set([...(s.off || []), t])] : (s.off || []).filter(x => x !== t);
      });
    }
    await disconnectServer(name, { keep: true });
    await connectServer(name).catch(() => {});
  }

  // ---------- tab completion ----------

  const listed = (names, help) => Object.fromEntries(names.map(n => [n, word(help)]));
  const serverNames = (next = null) => () => Object.fromEntries(Object.keys(policy.get().mcp).map(n => [n, word(summaryOf(n, policy.get().mcp[n]), next)]));
  const SANDBOX_SPEC = {
    net: word('internet for this agent', () => Object.fromEntries(NET_MODES.map(m => [m, word(MODE_HELP[m])]))),
    mac: word('services on your Mac', () => ({ ...Object.fromEntries(MAC_MODES.map(m => [m, word(MAC_HELP[m])])), '*': word('a port number') })),
    allow: word('let this agent reach a site, or a port on your Mac', { '*': word('', { always: word('for every agent (saved)') }) }),
    block: word('block a site or port', { '*': word('', { always: word('for every agent (saved)') }) }),
    remove: word('forget a rule', () => {
      const me = proxy.state(), saved = policy.get().network;
      return listed([...new Set([...me.allow, ...me.block, ...saved.allow, ...saved.deny.filter(h => !DEFAULT_DENY.includes(h)), ...me.ports.map(String), ...saved.mac_ports.map(String)])], 'a rule you set');
    }),
    serve: word('open the sandbox\'s localhost:<port> in your browser', { '*': word('', { '*': word('port on your Mac, if different') }) }),
    unserve: word('stop serving a port', () => listed([...served.keys()].map(String), 'being served')),
    docker: word('read-only Docker for the agent', { off: word('end it'), 30: word('for 30 minutes'), 120: word('for 2 hours') }),
    kube: word('read-only Kubernetes for the agent', async () => ({ off: word('end it'), ...listed((await kubeContexts().catch(() => ({ contexts: [] }))).contexts.map(c => c.name), 'a context'), 30: word('all contexts, for 30 minutes') })),
  };
  const MCP_SPEC = {
    install: word('install a server from a folder (this one if none given) or a URL'),
    update: word('review changes to a server and install them', serverNames()),
    remove: word('remove a server and its secrets', serverNames()),
    restart: word('restart a server', serverNames()),
    ...Object.fromEntries(MCP_MODES.map(m => [m, word(MCP_HELP[m], serverNames())])),
    sensitive: word('treat what a server returns as sensitive', serverNames({ on: word('new sites ask after it'), off: word('as usual') })),
    secret: word('store a token for a server in the Keychain', serverNames({ '*': word('the environment variable it reads') })),
  };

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

  // At most once a day it asks npm, PyPI and GitHub; otherwise it answers from what it remembers.
  async function tellUpdates() {
    if (!policy.get().updates || process.env.PI_OFFLINE) return;
    const line = summary(await findUpdates({
      latest: createLatest({ cacheFile: path.join(paths.home, 'updates.json') }),
      ownVersion: ownVersion(), piVersion: piSdk.VERSION, projects: { here: toolsFor(paths, project) }, imageCreated: await imageCreated(),
    }));
    if (line) ui?.ui.notify(line, 'info');
  }

  // ---------- wiring ----------

  return function ironharness(pi) {
    // A /reload makes a new pi instance: the MCP tools are registered again on it.
    piApi = pi;
    mcpTools.clear();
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
      description: 'Ask the user to make a file or folder on their Mac (outside the project) available in the sandbox, at the same path. Use before running bash commands on it, and whenever a path the user gave looks missing: it checks the Mac itself.',
      parameters: { type: 'object', required: ['path'], properties: {
        path: { type: 'string', description: 'Absolute path, or ~/...' },
        write: { type: 'boolean', description: 'true only if you need to change it' },
        reason: { type: 'string', description: 'One short sentence shown to the user' },
      } },
      async execute(_id, params, _signal, _onUpdate, ctx) {
        await start();
        const wantedPath = cleanPath(params.path, { cwd: ctx.cwd });
        if (wantedPath && !fs.existsSync(wantedPath)) throw new Error(notOnMac(wantedPath));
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
      if (!SANDBOXED_TOOLS.includes(event.toolName) && !mcpTools.has(event.toolName)) return { block: true, reason: REFUSED(`IronHarness only runs its sandboxed tools; ${event.toolName} is not one.`) };
    });

    // Never in the way of the message itself: whatever goes wrong here, it is still sent.
    pi.on('input', async (event, ctx) => {
      if (event.source === 'interactive') await askEarly(event.text, ctx?.cwd || project).catch(e => policy.log({ type: 'ask-early', error: e.message }));
    });

    // `!command` typed by you runs in the sandbox too, so what you see matches what the agent sees.
    pi.on('user_bash', () => ({ operations: bashOps }));

    pi.on('before_agent_start', async event => {
      // The first question waits a little for MCP servers, so their tools are there to use.
      await Promise.race([connecting, new Promise(r => setTimeout(r, 10_000).unref())]);
      const ports = proxy.openPorts();
      // Earlier conversations are never loaded in advance, only looked up.
      const past = policy.get().history ? '- Earlier conversations are not loaded. Only when the user refers to one, look it up with the history tool.\n' : '';
      let opened = ports.length ? `\nOn the user's computer, reachable right now: ${ports.map(p => `localhost:${p}`).join(', ')}\n` : '';
      const { mode, mac } = proxy.state();
      if (served.size) opened += `\nThe user is viewing these ports of this container in their own browser: ${[...served.values()].map(s => `localhost:${s.port}` + (s.macPort === s.port ? '' : ` (as localhost:${s.macPort} on their computer)`)).join(', ')}. A server you run there on 127.0.0.1 is enough.\n`;
      const on = [...new Set([...mcpTools.values()].map(t => t.server))];
      const { guarded } = proxy.state();
      const mcp = (on.length ? `- MCP servers: ${on.join(', ')} (tools mcp__<server>__…).\n` : '') +
        (guarded ? `- You have read data from ${guarded}, which the user marked sensitive: new sites ask them first. Don't send that data anywhere they didn't ask for.\n` : '');
      return { systemPrompt: `${event.systemPrompt}\n${SANDBOX_NOTES}${past}\nRight now:\n- ${NET_NOTE[mode]}\n- ${MAC_NOTE[mac]}\n${accessNote()}${mcp}${opened}` };
    });

    pi.on('session_start', async (_event, ctx) => {
      ui = ctx.hasUI ? ctx : null;
      current = ctx;
      // A resumed session can belong to another folder, whose instructions pi reads too.
      const unsafe = unsafeProjectFiles(project, repo) || (ctx.cwd !== project && fs.existsSync(ctx.cwd) ? unsafeProjectFiles(realPath(ctx.cwd)) : null);
      if (unsafe) { ctx.ui.notify(unsafe, 'error'); console.error(`ironharness: ${unsafe}`); process.exit(1); }
      // Warm the sandbox up without holding the prompt back. `ui` is null again if the session has ended.
      start().then(offerRepo).catch(e => ui?.ui.notify(`Sandbox failed to start: ${e.message}`, 'error'));
      // A new conversation starts without the sensitive data the last one read.
      if (_event.reason === 'new') { proxy.guard(null); mcpTrusted.clear(); }
      connecting = connectAll().catch(() => {});
      footer();
      const swapped = modelSwapped(ctx.model, args);
      if (swapped) ui ? ctx.ui.notify(swapped, 'warning') : console.error(`ironharness: ${swapped}`);
      if (!ui) return;
      if (_event.reason === 'startup') tellUpdates().catch(() => {});
      const off = _event.reason === 'startup' ? switchedOff(piDir(), extensions) : [];
      if (off.length) ctx.ui.notify(`Off inside ih: ${off.join(', ')} from your pi setup (they would run outside the sandbox). See README, "Plugins".`, 'info');
      if (_event.reason === 'startup') {
        for (const n of changedSources(policy.get().mcp)) ctx.ui.notify(`MCP server ${n}: its folder ${tilde(policy.get().mcp[n].source)} changed since you installed it. Nothing changes until you review it: /mcp update ${n}`, 'info');
      }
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
      await servers.closeAll();
      await sandbox.stop();
      await proxy.stop();
      ready = null;
    });

    pi.registerCommand('sandbox', {
      description: 'What this agent can reach: internet, your Mac, sites, shared folders; serve <port> to open the sandbox\'s localhost:<port> in your browser',
      getArgumentCompletions: text => piCompletions(SANDBOX_SPEC, text),
      handler: async (args, ctx) => {
        const words = args.trim().split(/\s+/).filter(Boolean);
        if (!words.length) return menu(ctx);
        if (!networkCommand(words)) ctx.ui.notify(USAGE, 'warning');
      },
    });
    pi.registerCommand('mcp', {
      description: 'MCP servers: install one from a folder, choose whether each call asks you, mark it sensitive, update, remove',
      getArgumentCompletions: text => piCompletions(MCP_SPEC, text),
      handler: async (args, ctx) => {
        const words = args.trim().split(/\s+/).filter(Boolean);
        try { words.length ? await mcpCommand(words, ctx) : await mcpMenu(ctx); }
        catch (e) { ctx.ui.notify(e.message, 'error'); }
      },
    });
    pi.registerCommand('add-dir', { description: 'Give the sandbox another file or folder: /add-dir <path> [rw]', handler: async (args, ctx) => shareCommand(args, ctx) });
  };
}
