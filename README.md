# IronHarness

Run an AI coding agent ([pi](https://github.com/earendil-works/pi)) in a Docker box where **you** decide what it can see,
who it can talk to, and what can leave. Built for the case where the agent isn't malicious, just
eager: it shouldn't leak your data by accident or route around a block when it's stuck.

## Try it (macOS, needs Docker or OrbStack)

```sh
npm link                    # optional: puts `ironharness` and `ih` on your PATH (or use node bin/ironharness.js)
ih start                    # background service + opens the control panel
ih run                      # the agent, in the box (first run builds the image)
ih run ~/projects/foo       # same, with that folder as its workspace (default: the current folder)
```

The model is a **fake** until you connect one: `ih model use anthropic claude-sonnet-5-5 && ih model key anthropic`
(also `openai`, `openrouter`, `ollama`, `custom`). Keys go in the macOS Keychain; the agent never sees them.

**Same folder, same paths.** Your project appears in the box at its real path (`/Users/you/proj`), so a path you
paste or drag into the prompt means the same file to you and the agent. Pi's sessions are filed by that path
under `~/.ironharness/pi-agent`. `ih run` starts a new session; type `/resume` in pi (or `ih run -- --resume`) to go back to an earlier one, `ih run -- -c` for the last.

**Tools stay installed.** The image ships git, rg, fd, python3/pip/uv, node/pnpm/tsc, gcc/make/cmake, sqlite3, jq and more.
Anything else the agent installs for itself (`npm -g`, `pip --user`, `uv tool`, `go/cargo install`) goes to
`~/.ironharness/tools` and is kept for next time. Downloads still go through the proxy, so you approve the registry once.

**Voice, inside pi.** `ih voice on`, then in pi press `ctrl+n` to start dictating and again to stop (or type `/voice`).
Words appear in the status bar as you speak; the final transcript is pasted into the prompt for you to check and send.
The mic is recorded on your Mac (needs `ffmpeg`: `brew install ffmpeg`), never in the box; the agent only gets the text you send.
Transcription is OpenRouter whisper by default (`ih model key openrouter`), or OpenAI / any OpenAI-compatible server, or a
**local command** (e.g. `whisper-cli -m model.bin -nt -f {wav}`) so audio never leaves the Mac. Set it in the control panel's Voice tab.
It is off until you turn it on; recordings stop after 3 minutes and are logged under Activity.

## What you control

| | |
|---|---|
| **Files** | The agent sees `/workspace` only. Share more with `ih share <path> [--rw]`, by dropping a path in the control panel, or by telling the agent about a file: it asks, you click Allow. Switch a share Off/Read/Read+Write live. |
| **Network** | No network in the container. Everything goes through a proxy on your Mac: unknown hosts wait for your click. Paste/file-drop sites are blocked by default. |
| **Data out** | Per-host upload limit (default 512 KB / 10 min). Passing it cuts the connection and raises an alert. |
| **Tools (MCP)** | Servers and individual tools are off until you switch them on. |
| **Model** | Pinned to the one you chose; key stays on the host. |
| **Panic** | `ih panic` or the red button: network off, all shares off, agent stopped. |

## Guardrails against accidents

- Every refusal the agent sees says the block is deliberate, to stop, and to ask you. It gets firmer after repeated blocks,
  and repeated blocks raise an alert in the panel.
- The agent's system notes tell it not to look for side doors, not to upload your files, and to avoid destructive commands.
- Shares are **copies**. Read-only copies are re-copied from your file if the agent touches them. Read-write shares sync both ways;
  before the agent overwrites one of your files the old version is saved (`~/.ironharness/backups`), deletions go to
  `~/.ironharness/trash`, and edit conflicts keep your version (`conflicts/`).
- Secrets (`.env`, `*.pem`, `id_rsa`, …), `node_modules` and symlinks are never copied from shared folders; `~/.ssh`, Keychains, browser profiles etc. can't be shared at all.

## How it works

```
agent container ──(ih-net: no route out)──> gate container ──> host proxy ──> internet (if you allow)
      │                                                          ├── MCP gateway (tools, request_access)
      └── /workspace, /mnt (copies of shares)                    ├── model gateway (adds API key)
                                                                  └── control panel + audit log
```

Container: non-root, all capabilities dropped, read-only root, no-new-privileges, memory/CPU/pid limits.
Data lives in `~/.ironharness` (`IRONHARNESS_HOME` to change). `ih doctor` checks the setup, `ih logs -f` tails the audit log.

## Limits (honest)

- Filtering is by host name; TLS isn't inspected, so once a host is allowed the agent can send it anything up to the upload limit.
- The upload limit is a tripwire, not a guarantee. Allow broad hosts sparingly.
- Model traffic goes through the model gateway, not the network policy, so your prompts and shared file contents go to the provider you chose.
- This is experimental. The old test suite (`tests-old/`) targeted the previous bubblewrap version and hasn't been ported yet.
