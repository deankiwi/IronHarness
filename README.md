# IronHarness

[pi](https://github.com/earendil-works/pi), with its tools in a Docker sandbox you control. It looks and works
like plain `pi` (your login, models, sessions and keybindings), but the model's commands and file access run in a
locked-down container, and anything beyond your project folder is asked for right in the terminal.

## Use it

Needs Docker (or OrbStack) and `pi` (`npm install -g @earendil-works/pi-coding-agent`).

```sh
npm link           # once: puts `ih` on your PATH
cd ~/projects/foo
ih                 # that's it (first run builds the sandbox image)
```

`ih -c` continues the last session, `ih -r` picks one, `ih -p "…"` is a one-off. Any pi flag works.

## What happens when it wants more

| The agent… | You see |
|---|---|
| reads or changes the project folder | nothing, it just works |
| reads a file you dragged in from elsewhere | *Let the agent read ~/Downloads/x.pdf?* Yes / always for this project / let it change it / No |
| connects to a new site | *Let the agent connect to registry.npmjs.org?* Yes / don't ask again / No |
| sends a lot of data to a site (512 KB per 10 min) | the connection is cut and you're asked whether to allow more |
| goes for `~/.ssh`, Keychains, browser profiles, `~/.pi`… | refused, no question |

Refusals tell the agent the block is deliberate and not to work around it.

In the session:

- `/sandbox`: menu for the network switch, allowed sites and shared folders. Shortcuts: `/sandbox net off`, `/sandbox allow github.com`, `/sandbox block x.com`.
- `/add-dir <path> [rw]`: share something before it asks.
- `!command` runs in the sandbox too.
- **ctrl+n** dictates: words appear as you speak, ctrl+n again puts the text in your prompt, esc discards. Local
  whisper.cpp, nothing leaves the Mac. Needs `brew install ffmpeg whisper-cpp` and `ih voice-setup`.

Run `ih` in as many terminals as you like; each has its own sandbox. `ih doctor` checks the setup.

## How it works

```
your Mac:  pi (login, model, sessions) ── proxy (asks you) ── internet
                 │ tools                    ▲
Docker:    sandbox ── internal network ── gate
```

- The sandbox is non-root, all capabilities dropped, read-only root, no network of its own, memory/CPU/pid limits.
- Your project is bind-mounted at its real path, so pasted paths work. Git hooks and config are read-only, so
  commits and branches work but `git remote add` and `git push -u` don't (do those yourself).
- Tools it installs (`npm -g`, `pip --user`, `uv tool`, `go`/`cargo install`) persist in `~/.ironharness/tools`.
- Only `read`, `write`, `edit`, `bash` and `request_access` exist. Other pi extensions, MCP, skills and project `.pi` config are off.
- Settings: `~/.ironharness/policy.json` (allowed and blocked sites, shares, upload limit, voice key, limits). Log: `~/.ironharness/log.jsonl`.

## Limits (honest)

- This guards against an eager agent making mistakes, not a determined attacker.
- pi itself runs on your Mac. The model can only act through the sandboxed tools, but that rests on pi behaving.
- The agent can change anything in the project, including scripts you might later run on your Mac. Review before running.
- The git protection covers the repository (and submodules) you start in. A repository the agent creates, or one
  nested in a subfolder, isn't covered.
- Sites are filtered by host name; TLS isn't inspected. The upload limit is a tripwire, not a guarantee.
- What the model reads goes to your model provider.
- Sharing something new restarts the sandbox: background processes stop and `/tmp` is emptied.
- `.env` files inside the project are visible to the agent, as with any coding agent.

`npm test` runs unit tests and an end-to-end test (real pi and Docker, scripted model).
