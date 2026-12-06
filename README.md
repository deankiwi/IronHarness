# pi-cage

Run the [pi coding agent](https://github.com/earendil-works/pi) in a bubblewrap sandbox on Linux,
with the host in charge of everything the agent can reach:

- **Network**: no network inside, only a socket to a host proxy. Unknown hosts wait for your
  approval in the web UI (allow always, allow 1h, or deny). There's also a kill switch.
- **Files**: the agent sees `/workspace` plus the host dirs you share at `/mnt/<name>`, each
  `ro`, `rw` or `off`. Changes apply live to running sandboxes.
- **MCP tools**: a host gateway that exposes only the servers and tools you enable.
- **Model**: a fake scripted model (`cage-mock`) for now, served host-side.
- **Web UI**: phone-friendly, token-protected, with an audit log.

## Quick start

```sh
sudo apt install bubblewrap socat        # once
cd ~/pi-cage && npm link                 # puts `cage` on PATH (or use ./bin/cage.js)
cage up -d                               # start the daemon, prints the UI link + token
cage run                                 # pi in the sandbox (installs pi into vendor/ first time)
cage down
```

## CLI cheatsheet

| | |
|---|---|
| `cage up [-d] [--lan] [--port N]` | start the daemon (`-d`: background, logs to `run/host.log`) |
| `cage down` / `cage status` / `cage ui` | stop / summary / print UI URL + token |
| `cage run [-- pi args]` | run pi, e.g. `cage run -- -c` to continue, `cage run -- -p "hi" </dev/null` |
| `cage allow <host> [--temp 60]` / `cage deny <host>` | network lists (`*.example.com` works) |
| `cage net on\|off` | network kill switch (cuts live connections too) |
| `cage mount <path> [--name n] [--ro\|--rw]` | share a dir at `/mnt/<name>` |
| `cage mount --name n --rw` | change an existing share's mode live |
| `cage unmount <name>` | remove a share |
| `cage mcp add <name> -- <cmd...>` | add a stdio MCP server (starts disabled) |
| `cage mcp enable\|disable <name> [tool]` | toggle a server, or one of its tools |

Try the demo MCP server: `cage mcp add demo -- node examples/demo-mcp-server.js`,
`cage mcp enable demo`, `cage mcp enable demo echo`.

State lives in `$PI_CAGE_HOME` (default `~/.local/share/pi-cage`): `policy.json`, `log.jsonl`,
`ui-token`, `workspace/`, `pi-agent/` (pi's config and sessions).

**From your phone**: `cage up -d --lan` binds the UI on all interfaces and prints LAN links
(IP and `<hostname>.local`). It still needs the token. It's plain HTTP, so only use it on a
network you trust (or over Tailscale).

## Security model

- The sandbox (`bwrap --unshare-all`) has loopback only. A socat bridge inside forwards
  `127.0.0.1:3128` to the host proxy's unix socket; that socket's directory is the only host
  socket mounted. The proxy resolves DNS host-side and decides per host.
- Host home is never mounted. `/usr` is read-only; `/home/agent` and `/tmp` are throwaway.
- Policy lives only on the host (proxy, MCP gateway, mounts manager). The agent can edit its own
  `pi-agent/` config, but `cage run` regenerates it on every launch and nothing there grants access.
- New user namespaces are disabled inside. A seccomp filter blocks `TIOCSTI`/`TIOCLINUX` (keystroke
  injection into your terminal), which is why interactive runs can keep the controlling terminal and pi's
  TUI works properly. If no filter is available for your CPU it falls back to `--new-session` and warns.
- The UI listens on 127.0.0.1 by default and checks a token, Host and Origin.
- Everything is logged to `log.jsonl` (network decisions, MCP calls, mount changes).

### Limits

- **Open files survive a mode flip.** Switching `rw` → `ro` or removing a share doesn't revoke
  file descriptors the agent already holds.
- **Hostname-level filtering only.** Once a host is allowed the agent can send it anything; there's
  no TLS inspection or URL/path rules. Allowing a big shared host (a CDN, `github.com`) allows all of it.
- Only ports 80 and 443 by default (`policy.json` → `network.ports`).
- **Needs** Linux with unprivileged user namespaces, `bubblewrap` and `socat` (`sudo apt install
  bubblewrap socat`), python3, and node ≥ 22.19.
- **Mac**: not supported natively. The plan is to run pi-cage inside a small Lima VM.
- Resource limits (`launch({ limits })` via `systemd-run --user --scope`) exist but `cage run` doesn't
  turn them on yet.

## Swapping the mock model for a real provider

pi talks to `http://model.cage.internal/v1` (OpenAI-compatible), which the proxy routes to
`src/model/` on the host. To use a real model:

1. **Recommended:** turn `src/model/index.js` into a forwarder. Keep the same socket, forward
   `/v1/chat/completions` to the provider (e.g. OpenRouter), and add the API key **host-side**
   from a file outside `PI_CAGE_HOME`. The key never enters the sandbox, and the agent doesn't
   need network access to the provider. Change the model id/name in `src/pi/config.js`.
2. Quick and less safe: in `src/pi/config.js`, point `baseUrl` at the provider, put the key in
   `apiKey`, and `cage allow <provider host>`. The agent can then read the key from `pi-agent/`
   and use it however it likes.

## Development

`npm test` runs everything, including `test/e2e.test.js`, which starts the daemon, runs real pi in
the sandbox against the scripted model, approves a pending host, toggles an MCP tool, flips a share
ro → rw live and resumes a session. Tests use a temp `PI_CAGE_HOME`. Design notes are in
`docs/ARCHITECTURE.md` and `docs/research/`.
