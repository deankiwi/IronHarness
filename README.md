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
| connects to a new site | *Let the agent connect to registry.npmjs.org?* This agent / every agent / No |
| connects to a service on your Mac | *Let the agent connect to port 5432 on your Mac?* |
| sends a lot of data to a site (512 KB per 10 min) | the connection is cut and you're asked whether to allow more |
| goes for `~/.ssh`, Keychains, browser profiles, `~/.pi`… | refused, no question |

While a network question is open the agent waits: a command's result is held until you answer, even if the
program inside gave up, and the agent is told what you decided.

Refusals tell the agent the block is deliberate and not to work around it.

In the session:

- `/sandbox`: menu for this agent's network and shared folders.
- `/add-dir <path> [rw]`: share something before it asks.
- `!command` runs in the sandbox too.
- **Hold space** to dictate: words appear in your prompt as you speak, let go to finish, then edit or send. Esc
  discards. A tapped space types as usual. Needs keyboard auto-repeat to be on and not set very slow. Local
  whisper.cpp, nothing leaves the Mac. Needs `brew install ffmpeg whisper-cpp` and `ih voice-setup`.

`ih doctor` checks the setup.

## Network

Each agent has its own two settings, so a tight one and a wide-open one can run side by side.

| Internet (`--net`) | | Your Mac (`--mac`) | |
|---|---|---|---|
| `off` | nothing | `off` | nothing |
| `locked` | only this agent's sites, never asks | `5432,3000` | those ports |
| `ask` (default) | saved sites pass, new ones ask | `ask` (default) | asks per port |
| `open` | any website, any port | `all` | every port |

```sh
ih --net locked --allow github.com,pypi.org     # tight
ih --net open --mac all                          # wide open, in another terminal
```

A `locked` agent ignores your saved sites and ports, and its Mac access is off unless you pass `--mac`.

| Change | This agent (inside `ih`) | Every agent (any terminal) |
|---|---|---|
| allow a site | `/sandbox allow github.com` (add `always` to save) | `ih allow github.com` |
| block a site | `/sandbox block github.com` | `ih block github.com` |
| take it back | `/sandbox remove github.com` (also unsaves it) | `ih remove github.com` |
| open a Mac port | `/sandbox mac 5432` | `ih allow mac:5432` |
| change mode | `/sandbox net locked`, `/sandbox mac off` | `network.mode` / `mac` in the policy file |

Removing or blocking also cuts connections that are already open. `*.example.com` matches subdomains only.

**Ports you open by number work as `localhost`.** With `--mac 3000,5432` (or `/sandbox mac 3000`, `ih allow
mac:3000`, or "Yes" to the prompt), `localhost:3000` in the sandbox is port 3000 on your Mac, for any protocol, so
documentation written for your machine just works. The agent can't also run its own server on that port.

Otherwise `localhost` is the sandbox itself, and your Mac is `host.docker.internal:<port>` (or `ih-forward <port>`
for non-HTTP). With `--mac ask` that first use is what raises the question; `--mac all` doesn't mirror every port.

Agents don't affect each other's rules, but two things are shared: saved lists (`always` / `ih allow`) and installed
tools in `~/.ironharness/tools`, so don't let a wide-open agent install things you wouldn't want a tight one to run.
Two agents in the same folder also edit the same files.

## How it works

```
your Mac:  pi (login, model, sessions) ── proxy (your rules) ── internet
                 │ tools                    ▲
Docker:    sandbox ── internal network ── gate
```

- The sandbox is non-root, all capabilities dropped, read-only root, no network of its own, memory/CPU/pid limits.
- Your project is bind-mounted at its real path, so pasted paths work. Git hooks and config are read-only, so
  commits and branches work but `git remote add` and `git push -u` don't (do those yourself).
- Tools it installs (`npm -g`, `pip --user`, `uv tool`, `go`/`cargo install`) persist in `~/.ironharness/tools`.
- Only `read`, `write`, `edit`, `bash` and `request_access` exist. Other pi extensions, MCP, skills and project `.pi` config are off.
- Settings: `~/.ironharness/policy.json` (allowed and blocked sites, shares, upload limit, voice model, limits). Log: `~/.ironharness/log.jsonl`.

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
