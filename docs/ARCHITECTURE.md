# pi-cage architecture (build contract)

Plain Node (>=22, ESM, no build step). Keep dependencies at zero where reasonable.
Research notes: `docs/research/*.md` and spikes. Read the ones relevant to your part.

## Processes
- `cage up`: starts the host daemon (`src/host.js`). It runs the proxy, MCP gateway, mock model, mounts manager and web UI in one process.
- `cage run [-- <pi args>]`: launches pi inside a bwrap sandbox (`src/sandbox/`). It needs the daemon up.
- `cage status|down`: housekeeping.

## Paths
`PI_CAGE_HOME` defaults to `~/.local/share/pi-cage`. Tests must always set it to a temp dir.
- `policy.json` holds all user-controlled state. Only `src/core/store.js` touches it.
- `log.jsonl` is the audit log of network, MCP and mount events, written via `store.log(event)`.
- `ui-token` holds the random token for the UI.
- `run/egress/proxy.sock` is the host proxy socket, the sandbox's only way out. Its dir is bind-mounted read-only (never all of `run/`), so a restarted proxy is picked up live.
- `run/host.pid`, `run/host.json` (pid, UI port, URLs) and `run/host.log` (for `cage up -d`) belong to the daemon.
- `run/mcp.sock` and `run/model.sock` are internal HTTP services.
- `pi-agent/` is pi's `PI_CODING_AGENT_DIR` (config, models.json, mcp.json, sessions). It is mounted into the sandbox.
- `workspace/` is mounted at `/workspace` in the sandbox, which is pi's cwd. Sessions are keyed by cwd, so keep it fixed.

## Binaries
bwrap and socat come from `$CAGE_BWRAP` / `$CAGE_SOCAT`, then PATH, then `/tmp/claude-1000/pc/root/usr/bin/` (temporary unpacked debs).

## policy.json (owned by store.js)
```json
{
  "network": { "enabled": true, "lan_default": true,
               "allow": ["github.com"], "deny": [],
               "temp": [{"host": "example.com", "expires": 1765000000000}],
               "ports": [80, 443] },
  "mcp": { "servers": { "<name>": { "url": "http://...", "command": "...", "args": [],
                                    "enabled": false, "tools": { "<tool>": true } } } },
  "mounts": [ { "name": "notes", "host_path": "/home/dean/notes", "mode": "ro" } ]
}
```
Host patterns: an exact host, or `*.example.com` for any subdomain. Mount mode is `ro`, `rw` or `off`, and inside the sandbox mounts appear at `/mnt/<name>`.

## Module contract
Each module exports `create({ store, paths })` and returns `{ start(), stop(), ...api }`.
Modules react to `store.on('change', (policy, prev) => ...)`. The UI only edits the store, apart from pending approvals.
- `src/proxy/` exposes events `pending` ({id, host, port, ts}) and `resolved`, plus `decide(id, 'allow'|'allow-temp'|'deny', {minutes})` and `listPending()`.
  It listens on `run/egress/proxy.sock` (HTTP proxy with CONNECT and absolute-URI). Hosts `*.cage.internal` are routed internally and always allowed:
  `mcp.cage.internal` goes to `run/mcp.sock`, and `model.cage.internal` goes to `run/model.sock`. Note that pi sends even plain http via CONNECT.
  Decision order: internal → network off → deny → allow/temp → LAN default (private IPs/localhost) → pending (held 60s, then 403).
- `src/mcp/` is the gateway on `run/mcp.sock`, path `/mcp` (streamable HTTP). It aggregates enabled servers, filters tools, rejects disabled calls, and sends `tools/list_changed` on toggle.
- `src/model/` is a mock OpenAI-compatible server on `run/model.sock`. It is scripted and can return tool calls.
- `src/sandbox/` contains the launcher and the mounts manager, which applies policy.mounts live to running sandboxes.
- `src/ui/` holds the web UI and JSON API on 127.0.0.1:7070 (token auth), with SSE for live pending prompts. `--lan` binds 0.0.0.0 and also accepts the Pi's LAN names/IPs as Host. `GET /api/state` returns `tools` as the gateway's flat `listTools()` array.
- `src/host.js` composes the modules. `bin/cage.js` is the CLI; every policy change goes through the UI API so the daemon is the single writer.
- TTY: interactive `cage run` keeps the controlling terminal (no `--new-session`) because a seccomp filter blocks `ioctl(TIOCSTI/TIOCLINUX)`; without one it falls back to `--new-session` and warns.
