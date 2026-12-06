# Proxy research (2026-12-06)

## Recommendation: build a small Node proxy

Write one Node process (~300-500 lines, no deps or very few) that is the
CONNECT/HTTP proxy, policy engine, and web UI. Use kernel network namespaces
for isolation, so the proxy is the only way out.

Why not reuse:
- **squid / tinyproxy**: apt only (needs sudo). Static ACL files plus reloads.
  No "hold this request while the user decides" hook. You would still have to
  build the UI and prompt logic around them. Overkill.
- **mitmproxy + addon**: installs fine in a venv (12.3.1, aarch64 wheels
  resolve, Python 3.13 works). An addon can hold flows (`flow.intercept()`)
  and has a web UI. But it is heavy (~40 deps, Rust core), MITM-first, and its
  UI is a traffic inspector, not an allow-list manager. Keep it as the upgrade
  path if path-level rules are ever needed.
- **Stripe smokescreen**: Go (no Go here). Built for SSRF egress ACLs from a
  static YAML. No interactive prompts.
- **Envoy**: far too heavy for this. Awkward on Pi and macOS.
- **@anthropic-ai/sandbox-runtime** (npm, v0.0.x): the same idea (bwrap+socat
  on Linux, Seatbelt on macOS, with a domain allow-list proxy). Good reference
  design, but it needs `bwrap` and `socat`. Neither is installed, and there is
  no passwordless sudo. Its policy is also static. Worth reading for the
  macOS Seatbelt profile.

## What I verified on this Pi
- node 24.21, npm 11, python 3.13 + venv (venv has pip, system has none).
- pypi.org and registry.npmjs.org are reachable.
- Not installed: squid, tinyproxy, mitmproxy, bwrap, socat, slirp4netns, go,
  docker. No passwordless sudo. nftables is installed.
- `unshare -rn` (unprivileged user+net namespace) **works**.
- PoC (`/tmp/claude-1000/poc/`): a child process in `unshare -rn` has only a
  loopback interface, no DNS, and fails direct connects. A tiny Node bridge
  inside forwards `127.0.0.1:3128` to a Unix socket where the host proxy
  listens. With `https_proxy` set: the allowed host returned 200, the denied
  host got 403 on CONNECT, and the proxy logged ALLOW/DENY with hostnames.
- Gotcha: Node's `fetch` ignores `https_proxy` unless
  `NODE_USE_ENV_PROXY=1` is set (on Node 24). Without it, the request fails
  with EAI_AGAIN (no leak, just failure). pi is a Node app, so set it.

## HTTPS
- CONNECT gives the hostname in cleartext, with no TLS interception. That is
  enough for host/port rules. The proxy resolves DNS itself, so the
  sandbox needs no resolver (the netns has none). This also blocks DNS
  tunnelling.
- Optional hardening: peek at the ClientHello SNI and require it to match the
  CONNECT host (stops domain-fronting-ish tricks). It is cheap: about 50
  lines of parsing.
- MITM is only needed for path, method, or body rules (e.g. allow
  `github.com/myorg/*` only) or for logging request contents. Costs: a CA to
  generate and trust in every client (Node `NODE_EXTRA_CA_CERTS`, Python
  certifi/`REQUESTS_CA_BUNDLE`, git, curl), breakage with cert pinning, the
  CPU cost of re-encrypting, and a CA key that is now a juicy secret. Skip it
  for v1.
- Block IP-literal CONNECTs unless explicitly allowed. Re-check the
  *resolved* IP against private ranges when deciding the "LAN allowed"
  default (prevents DNS rebinding a public name onto a LAN IP, or vice versa).

## Isolation per platform
- **Linux (Pi)**: `unshare -rn` (or bwrap with `--unshare-net` if it gets
  installed later) plus a bridge process inside the namespace. There is no
  route out except the Unix socket, so it is enforced, not advisory.
  Non-HTTP LAN access (e.g. ssh to a NAS) would need explicit extra
  TCP port-forwards through the same bridge.
- **macOS later**: no netns. Use `sandbox-exec` with a Seatbelt profile that
  denies network except `localhost:3128` (sandbox-runtime does this). The
  proxy code stays the same.

## Sketched design
```
[pi in netns] --127.0.0.1:3128--> bridge --unix sock--> cage-proxy (host)
                                                          |- policy engine
                                                          |- UI http://<pi-lan-ip>:7070 (token auth)
                                                          '- SSE push for pending prompts
```
- `cage run -- pi ...`: starts the proxy if needed, then
  `unshare -rn`, `ip link set lo up`, the bridge, and execs pi with
  `HTTP(S)_PROXY`, `NO_PROXY=` and `NODE_USE_ENV_PROXY=1` set.
- Decision order: global off → deny; deny list → deny; permanent or
  unexpired temp allow → allow; LAN/loopback and `lan_default` → allow;
  otherwise → **pending**.
- Pending: hold the CONNECT open (default 60s) while the UI shows
  "allow forever / 15 min / session / deny". On timeout reply
  `403` with an `X-Cage-Pending` header so a retry succeeds once it is
  approved. Coalesce duplicate requests for the same host.
- Temp grants live in memory, or in state with `expires`. "Session" means
  until `cage run` exits.

`~/.config/pi-cage/policy.json` (written by the UI, hand-editable):
```json
{
  "network": "on",
  "lan_default": "allow",
  "pending_timeout_s": 60,
  "allow": ["openrouter.ai", "*.github.com", "registry.npmjs.org"],
  "deny":  ["*.tracking.example"],
  "temp":  [{"host": "pypi.org", "expires": "2026-12-06T16:00:00Z"}],
  "ports": [443, 80]
}
```
Plus an append-only `log.jsonl` (time, host, port, decision) for the UI's
history view.
