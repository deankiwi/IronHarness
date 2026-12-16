// Read-only windows onto your Docker and your Kubernetes clusters, opened only when you say so.
//
//   sandbox: docker / kubectl ──> localhost:<port> ──(ih proxy)──> filter on your Mac ──> Docker socket
//                                                                                     └─> kubectl proxy --context <c>
//
// The filter runs in pi's process on your Mac. It answers only requests carrying this grant's token,
// lets through reads (GET/HEAD) on an allowlist, and refuses everything else, so whatever the agent
// runs in the sandbox can look but not change. Your Docker socket and kubeconfig never enter the
// sandbox; for Kubernetes, `kubectl proxy` on your Mac holds your login and the filter sits in front.
import { spawn, execFile } from 'node:child_process';
import crypto from 'node:crypto';
import http from 'node:http';

const DOCKER = process.env.IRONHARNESS_DOCKER || 'docker';
const KUBECTL = process.env.IRONHARNESS_KUBECTL || 'kubectl';

// ---------- what may pass ----------

// Docker Engine API reads. Not included, though they are GETs: archive and export (copy whole
// filesystems out), images/get (image export), and anything that upgrades the connection (attach).
const DOCKER_READS = [
  /^\/_ping$/, /^\/version$/, /^\/info$/, /^\/system\/df$/, /^\/events$/,
  /^\/containers\/json$/, /^\/containers\/[^/]+\/(json|logs|top|stats|changes)$/,
  /^\/images\/json$/, /^\/images\/.+\/(json|history)$/,
  /^\/networks$/, /^\/networks\/[^/]+$/, /^\/volumes$/, /^\/volumes\/[^/]+$/,
];

const READ_METHODS = new Set(['GET', 'HEAD']);

/** Why a Docker API request is refused, or null if it may pass. */
export function dockerRefusal(method, url, headers = {}) {
  if (!READ_METHODS.has(method)) return `${method} would change something; this access is read-only`;
  if (headers.upgrade) return 'attaching to a container is not reading';
  const p = String(url).split('?')[0].replace(/^\/v\d+(\.\d+)?(?=\/)/, '');
  if (/(^|\/)\.\.?(\/|$)/.test(p)) return 'unusual path';
  if (!DOCKER_READS.some(r => r.test(p))) return `${p} is not one of the read-only endpoints (containers, images, networks, volumes, logs, info)`;
  return null;
}

/** Why a Kubernetes API request is refused, or null. Mirrors the built-in "view" role, roughly. */
export function kubeRefusal(method, url, headers = {}) {
  if (!READ_METHODS.has(method)) return `${method} would change something; this access is read-only`;
  if (headers.upgrade) return 'exec, attach and port-forward are not reading';
  let p = String(url).split('?')[0];
  try { p = decodeURIComponent(p); } catch { return 'unusual path'; }
  if (/(^|\/)\.\.?(\/|$)/.test(p)) return 'unusual path';
  if (/(^|\/)secrets(\/|$)/.test(p)) return 'Secrets are left out of read-only access';
  if (/\/(exec|attach|portforward|proxy)(\/|$)/.test(p)) return 'exec, attach, port-forward and proxy are not reading';
  return null;
}

// ---------- the filter ----------

/**
 * An HTTP server on 127.0.0.1 that passes allowed requests to `upstream(req)` -> { socketPath } or
 * { host, port, path }. `token` must arrive as an X-IronHarness-Token header, or as the first part of
 * the path (kubectl won't send credentials over plain HTTP, but the server URL it uses as given).
 */
function filterServer({ token, refusal, upstream, refuse, onRequest }) {
  const want = Buffer.from(token);
  const authed = req => {
    const inPath = /^\/([0-9a-f]{48})(\/.*)$/.exec(req.url);
    const given = Buffer.from(String(req.headers['x-ironharness-token'] || inPath?.[1] || ''));
    if (given.length !== want.length || !crypto.timingSafeEqual(given, want)) return false;
    if (inPath && !req.headers['x-ironharness-token']) req.url = inPath[2];
    return true;
  };
  const server = http.createServer(async (req, res) => {
    if (!authed(req)) return refuse(res, 401, 'missing or wrong IronHarness token');
    const why = refusal(req.method, req.url, req.headers);
    onRequest?.({ method: req.method, url: req.url.slice(0, 300), refused: why || undefined });
    if (why) return refuse(res, 403, why, req.url);
    let to;
    try { to = await upstream(req); } catch (e) { return refuse(res, 502, e.message); }
    if (!to) return refuse(res, 404, 'unknown target');
    const headers = { ...req.headers };
    delete headers['x-ironharness-token'];
    if (to.host) headers.host = `${to.host}:${to.port}`;
    const up = http.request({ method: req.method, path: to.path ?? req.url, headers, agent: false,
      ...(to.socketPath ? { socketPath: to.socketPath } : { host: to.host, port: to.port }) },
    r => { res.writeHead(r.statusCode, r.headers); r.pipe(res); });
    up.on('error', e => { if (!res.headersSent) refuse(res, 502, e.message); else res.destroy(); });
    res.on('close', () => up.destroy());
    req.pipe(up);
  });
  // Connection upgrades (exec, attach, port-forward) are never passed on.
  server.on('upgrade', (req, sock) => sock.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n'));
  return {
    async listen() { await new Promise((r, j) => { server.once('error', j); server.listen(0, '127.0.0.1', r); }); return server.address().port; },
    async close() { server.closeAllConnections?.(); await new Promise(r => server.close(() => r())); },
  };
}

const MESSAGE = why => `Blocked by IronHarness: ${why}. The user gave read-only access; do not look for another way to make changes. Tell the user what you need.`;

// What a model usually wants from `docker exec` or `docker cp` is something it can do another way.
function dockerMessage(why, url) {
  const p = String(url).split('?')[0];
  if (/\/(exec|attach)(\/|$)/.test(p)) return `Blocked by IronHarness: docker exec is not part of read-only access. To query a database or service in a container, connect from this sandbox instead: "docker port <container>" shows the port it publishes on the user's computer; run "ih-forward <that port>", then connect to localhost:<that port> (credentials are usually in "docker inspect"). Do not try to change anything in other ways.`;
  if (/\/(archive|export)$/.test(p)) return 'Blocked by IronHarness: copying files out of containers is not part of read-only access. "docker logs" and "docker inspect" work; for anything else, ask the user.';
  return MESSAGE(why);
}

// ---------- Docker ----------

/** Where your docker CLI talks to: { socketPath } or { host, port }. */
export async function dockerEndpoint(env = process.env) {
  let host = env.DOCKER_HOST;
  if (!host) {
    host = await new Promise((resolve, reject) => execFile(DOCKER, ['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}'], { timeout: 15_000 },
      (err, out) => err ? reject(new Error('could not ask docker where its socket is')) : resolve(out.toString().trim())));
  }
  if (host.startsWith('unix://')) return { socketPath: host.slice('unix://'.length) };
  const m = /^tcp:\/\/([^:/]+):(\d+)/.exec(host);
  if (m) return { host: m[1], port: Number(m[2]) };
  throw new Error(`IronHarness can't use this Docker endpoint for read-only access: ${host}`);
}

export async function createDockerAccess({ endpoint, onRequest } = {}) {
  const to = endpoint || await dockerEndpoint();
  const token = crypto.randomBytes(24).toString('hex');
  const filter = filterServer({
    token, onRequest, refusal: dockerRefusal,
    upstream: () => to,
    refuse: (res, code, why, url) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify({ message: dockerMessage(why, url) })); },
  });
  const port = await filter.listen();
  return { port, token, stop: () => filter.close() };
}

/** Files for the sandbox's home so its docker CLI uses the filter: a context named "ironharness". */
export function dockerFiles(port, token) {
  const name = 'ironharness';
  const hash = crypto.createHash('sha256').update(name).digest('hex');
  return {
    '.docker/config.json': JSON.stringify({ currentContext: name, HttpHeaders: { 'X-IronHarness-Token': token } }, null, 2),
    [`.docker/contexts/meta/${hash}/meta.json`]: JSON.stringify({ Name: name, Metadata: {}, Endpoints: { docker: { Host: `tcp://localhost:${port}`, SkipTLSVerify: false } } }),
  };
}

// ---------- Kubernetes ----------

/** Your kubeconfig's contexts (names, default namespaces) and the current one. No credentials. */
export async function kubeContexts(env = process.env) {
  const out = await new Promise((resolve, reject) => execFile(KUBECTL, ['config', 'view', '-o', 'json'], { timeout: 15_000, env },
    (err, stdout) => err ? reject(new Error(err.code === 'ENOENT' ? 'kubectl is not installed on this Mac' : 'kubectl could not read your kubeconfig')) : resolve(stdout)));
  const cfg = JSON.parse(out);
  return {
    current: cfg['current-context'] || null,
    contexts: (cfg.contexts || []).map(c => ({ name: c.name, namespace: c.context?.namespace || null })),
  };
}

/**
 * `contexts`: [{ name, namespace }] the agent may read. Each gets its own `kubectl proxy` on your Mac,
 * started the first time it is used. `startProxy(context)` -> { port, stop } can be swapped in tests.
 */
export async function createKubeAccess({ contexts, onRequest, startProxy = kubectlProxy } = {}) {
  const token = crypto.randomBytes(24).toString('hex');
  const proxies = new Map(); // index -> Promise<{ port, stop }>
  const filter = filterServer({
    token, onRequest, refusal: (m, url, h) => /^\/k\/\d+(\/|$)/.test(url) ? kubeRefusal(m, url.replace(/^\/k\/\d+/, '') || '/', h) : 'unknown path',
    upstream: async req => {
      const [, n, rest] = /^\/k\/(\d+)(.*)$/.exec(req.url);
      const c = contexts[Number(n)];
      if (!c) return null;
      if (!proxies.has(n)) {
        const started = startProxy(c.name);
        proxies.set(n, started);
        started.catch(() => proxies.delete(n));
      }
      const { port } = await proxies.get(n);
      return { host: '127.0.0.1', port, path: rest || '/' };
    },
    refuse: (res, code, why) => {
      res.writeHead(code, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ kind: 'Status', apiVersion: 'v1', metadata: {}, status: 'Failure', message: MESSAGE(why),
        reason: { 401: 'Unauthorized', 403: 'Forbidden', 404: 'NotFound' }[code] || 'ServiceUnavailable', code }));
    },
  });
  const port = await filter.listen();
  return {
    port, token, contexts,
    async stop() {
      await filter.close();
      for (const p of proxies.values()) await p.then(x => x.stop(), () => {});
      proxies.clear();
    },
  };
}

/** `kubectl proxy` for one context, on a free loopback port. It ends when this process does. */
export function kubectlProxy(context) {
  return new Promise((resolve, reject) => {
    // The shell waits on stdin and stops kubectl once it closes, so a crashed pi leaves nothing behind.
    const child = spawn('sh', ['-c', '"$0" "$@" & k=$!; cat >/dev/null; kill $k 2>/dev/null', KUBECTL, 'proxy',
      `--context=${context}`, '--port=0', '--address=127.0.0.1'], { stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '', err = '';
    const timer = setTimeout(() => fail('timed out (does this context need you to sign in first?)'), 30_000);
    const fail = why => { clearTimeout(timer); child.stdin.end(); reject(new Error(`kubectl proxy for ${context}: ${err.trim().split('\n').pop() || why}`)); };
    child.on('error', e => fail(e.message));
    child.on('exit', code => fail(`exit ${code}`));
    child.stderr.on('data', d => { err = (err + d).slice(-2000); });
    child.stdout.on('data', d => {
      out += d;
      const m = /Starting to serve on 127\.0\.0\.1:(\d+)/.exec(out);
      if (!m) return;
      clearTimeout(timer);
      child.removeAllListeners('exit');
      resolve({ port: Number(m[1]), stop: async () => { child.stdin.end(); } });
    });
  });
}

/** The sandbox's ~/.kube/config: the same context names, each leading to the filter. */
export function kubeFiles(port, token, contexts, current) {
  const pick = contexts.some(c => c.name === current) ? current : contexts[0]?.name;
  return {
    '.kube/config': JSON.stringify({
      apiVersion: 'v1', kind: 'Config',
      clusters: contexts.map((c, i) => ({ name: c.name, cluster: { server: `http://localhost:${port}/${token}/k/${i}` } })),
      users: [{ name: 'ironharness-read-only', user: {} }],
      contexts: contexts.map(c => ({ name: c.name, context: { cluster: c.name, user: 'ironharness-read-only', ...(c.namespace ? { namespace: c.namespace } : {}) } })),
      'current-context': pick,
    }, null, 2),
  };
}
