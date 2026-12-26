# IronHarness

[pi](https://github.com/earendil-works/pi), with its tools in a Docker sandbox you control. It looks and works
like plain `pi` (your login, models, sessions and keybindings), but the model's commands and file access run in a
locked-down container, and anything beyond your project folder is asked for right in the terminal.

## In pictures

```mermaid
flowchart LR
  you(["You"]) -- "asks for a change" --> agent["AI agent"]
  subgraph box["Docker sandbox"]
    agent --> project["Your project<br/>works freely"]
  end
  agent -- "wants a website<br/>or another file" --> ask{"Asks you"}
  ask -- "Yes" --> ok["Goes ahead"]
  ask -- "No" --> no["Blocked"]
  agent -- "wants your passwords<br/>or keys" --> never["Always blocked"]
```

The agent tries to reach Google. Nothing leaves until you answer, and **No** is already picked:

![Let the agent connect to www.google.com? No / Yes, this agent until you quit / Yes, every agent from now on](docs/images/ask-website.png)

You say No. The agent is told to stop trying:

![The user did not allow www.google.com. Blocked for this agent.](docs/images/said-no.png)

It wants a file from your Downloads folder. You pick **Yes, for this session**:

![Let the agent read ~/Downloads/budget.txt? Yes, for this session is picked](docs/images/ask-file-yes.png)

Now it can read that file, and only that one:

![read ~/Downloads/budget.txt shows the file's contents](docs/images/read-file.png)

It goes for your SSH key. Refused, no question asked:

![~/.ssh/id_ed25519 is in a protected location. IronHarness never shares such places.](docs/images/refused.png)

## Install

On a Mac with:

- **Node 22.19 or later**
- **OrbStack or Docker Desktop**, running
- **pi 1.x** (`npm install -g @earendil-works/pi-coding-agent`; tested with 1.10)

```sh
git clone https://github.com/deankiwi/IronHarness.git ~/ironharness
cd ~/ironharness && npm link    # puts `ih` on your PATH; keep the folder, `ih` runs from it
ih doctor                       # checks the above
ih completion install           # optional: Tab completes ih's commands and options in zsh or bash
```

### Optional: dictation

Only needed to dictate by holding space; everything else works without it.

```sh
brew install ffmpeg whisper-cpp   # ffmpeg records the microphone; whisper.cpp turns speech into text offline
ih voice-setup                    # downloads the speech model (~470 MB) to ~/.ironharness/models
```

The speech model is OpenAI's [Whisper](https://github.com/openai/whisper) (MIT licence), converted for
[whisper.cpp](https://github.com/ggml-org/whisper.cpp) and downloaded from that project's
[Hugging Face page](https://huggingface.co/ggerganov/whisper.cpp). The download is pinned to one revision and
checked against its SHA-256, and is refused if it doesn't match. The model is data, not a program, and runs
entirely on your Mac.

Then tell pi which model to use. If you already use pi, there is nothing to do: `ih` uses the same login, models
and default. Otherwise either sign in (`ih auth login`, or `/login` inside), or use a local model:

### A model on your own hardware

Any OpenAI-compatible server (vLLM, llama.cpp, LM Studio, Ollama…). In `~/.pi/agent/models.json`:

```json
{ "providers": { "local": {
  "baseUrl": "http://localhost:11434/v1", "api": "openai-completions", "apiKey": "local",
  "models": [{ "id": "YOUR-MODEL" }] } } }
```

and in `~/.pi/agent/settings.json`:

```json
{ "defaultProvider": "local", "defaultModel": "YOUR-MODEL" }
```

Merge these into the files if they already exist. `apiKey` is required even if your server ignores it. **Set the
default**: otherwise pi may pick a cloud provider it has a key for. Some servers also need
`"compat": { "supportsDeveloperRole": false }` on the provider.

pi runs on your Mac, so it talks to the model directly; the sandbox's network rules don't apply to it and the agent
needs no access to your model server.

pi itself also contacts pi.dev (version and model lists), GitHub (to fetch `fd`/`rg` if missing) and npm (for
packages in your settings) when it starts. To stop that, set `PI_OFFLINE=1` in your shell
(`brew install fd ripgrep` first). `/share` and `/bug` upload things when you type them.

## Updates

```sh
ih update
```

moves IronHarness to the newest release and says what changed. If the new version needs it, it also updates pi (when
installed with npm), rebuilds the sandbox image and refreshes Tab completion, then runs `ih doctor`. It stops without
touching anything if you have changed files in the folder you cloned. Sessions already open keep the old version.

`ih` says at startup when there is a newer IronHarness or pi, when tools the agent installed in this project are out of
date, or when the sandbox image is more than 30 days old. `ih updates` shows the details for every project and how to
update; it installs nothing. To check, `ih` asks GitHub for IronHarness's releases and sends package names to
registry.npmjs.org and pypi.org, at most once a day; set `"updates": false` in `policy.json` (or `PI_OFFLINE=1`) to
stop that. Go and Rust tools aren't checked.

If you have 0.4.0 or older, `ih update` isn't there yet: run `git pull` in the folder you cloned (`~/ironharness`) once.

## Use it

```sh
cd ~/projects/foo
ih                 # that's it (first run builds the sandbox image)
```

`ih -c` continues the last session, `ih -r` picks one, `ih -p "…"` is a one-off. Most pi flags work; the ones that
would run things on your Mac outside the sandbox (`-e`, `-a`, `--tools` naming other tools) are refused.

### If you already have a pi setup

| Works as usual | Off inside `ih` |
|---|---|
| login, `models.json`, settings, themes, prompt templates, your global `AGENTS.md`, sessions | extensions, skills, pi's own MCP servers (`mcp.json`), codemode, project `.pi` settings |

The things in the right column would run on your Mac, outside the sandbox. `ih` says at startup what it left off,
and warns if your default provider disappeared with it. `pi` itself is unaffected. Sessions are shared, so resuming
an `ih` session with plain `pi` continues it without the sandbox. For MCP servers inside `ih`, see
[MCP servers](#mcp-servers).

### Plugins

To load an extension anyway, list it in `~/.ironharness/policy.json`:

```json
{ "extensions": ["~/.pi/agent/extensions/my-provider.ts", "builtin:llama.cpp"] }
```

Only paths under `~/.pi` (which the agent can never be given) and `builtin:` names are accepted. **A listed
extension has full access to your Mac**: files, keys, network, and it can see or change what the agent does. List
only code you would run yourself. Its commands and providers work; **tools** it adds stay off, because they would
act outside the sandbox.

## What happens when it wants more

| The agent… | You see |
|---|---|
| reads or changes the project folder | nothing, it just works |
| reads a file you dragged in from elsewhere | *Let the agent read ~/Downloads/x.pdf?* Yes / always for this project / let it change it / No |
| connects to a new site | *Let the agent connect to registry.npmjs.org?* This agent / every agent / No |
| connects to a service on your Mac | *Let the agent connect to port 5432 on your Mac?* |
| sends a lot of data to a site (512 KB per 10 min) | the connection is cut and you're asked whether to allow more |
| uses a tool of an [MCP server](#mcp-servers) you installed | *Let the agent use gitlab: list_merge_requests?* with its arguments (unless you chose otherwise) |
| goes for `~/.ssh`, Keychains, browser profiles, `~/.pi`… | refused, no question |

Name a folder, file or URL in your message and you're asked as you press Enter, before the agent starts. So is
`localhost:8000` if something is listening there on your Mac. If there are several, "No to all" skips
the rest; you're only asked about those again if the agent tries to use one. `"ask_early": false` in `policy.json` turns this off.

"No" is highlighted first, so pressing Enter without reading gives nothing away.

While a network question is open the agent waits: a command's result is held until you answer, even if the
program inside gave up, and the agent is told what you decided.

Refusals tell the agent the block is deliberate and not to work around it.

In the session:

- `/sandbox`: menu for this agent's network and shared folders.
- `/mcp`: [MCP servers](#mcp-servers) you installed.
- **Tab** completes `/sandbox` and `/mcp` options as you type, each with a short description.
- `/add-dir <path> [rw]`: share something before it asks.
- `!command` runs in the sandbox too.
- **Hold space** to dictate: words appear in your prompt as you speak, let go to finish, then edit or send. Esc
  discards. A tapped space types as usual. Needs keyboard auto-repeat to be on and not set very slow. Local
  whisper.cpp: nothing leaves the Mac unless you turn on [correction](#dictation). Needs the
  [optional dictation setup](#optional-dictation).

`ih doctor` checks the setup.

## Dictation

Words appear as you speak, and the whole recording is transcribed again when you let go. So that technical names
come out right, whisper is told to expect the project's name, file and folder names, and names from the last few
messages. This stays on your Mac. File contents are never read for it, dot-files and anything shaped like a key or
password are left out, and `"vocabulary": false` under `voice` turns it off. (The words are on whisper's command
line while it runs, so other programs on your Mac could see them.)

**Correction (off by default).** A language model can take a second look and fix misheard words and your own slips
("port 3000, no sorry, 5000"). Add `correct` under `voice` in `~/.ironharness/policy.json`. A server on your own
hardware (any OpenAI-compatible one):

```json
"voice": { "correct": { "url": "http://127.0.0.1:8080/v1", "model": "your-model" } }
```

Or a provider pi already knows, with pi's login:

```json
"voice": { "correct": { "provider": "openrouter", "model": "upstage/solar-mini-4-5",
                        "extra_body": { "reasoning": { "effort": "none" } } } }
```

**This sends data to that address**, for each thing you dictate: the transcript; file and folder names from the
project and names from the conversation; and the text of your and the agent's last few messages (up to six, 500
characters each; no tool output). Recognised secrets are removed from the names and messages, but that is pattern
matching and can miss things, and what you say is sent as it is. With a remote model this all leaves your Mac,
whatever `--net` says. `ih` says where it goes when it starts. `"conversation": false` leaves the messages out.

| Setting | |
|---|---|
| `url` + `model` | the endpoint; `/chat/completions` is added to the URL |
| `provider` + `model` | instead of `url`: use pi's provider (its `models.json` and login) |
| `key_env` or `key_file` | with `url`: the environment variable or file holding the API key |
| `timeout_ms` | how long to wait (default 5000) |
| `conversation` | `false`: don't send recent messages |
| `extra_body` | more fields for the request, such as turning a model's reasoning off |

Your words appear at once, exactly as without correction. The correction replaces them a moment later only if you
haven't typed, moved the cursor or sent in the meantime, and one undo (ctrl+-) gives back what was heard. If you
speak again first, both are checked together. An answer is thrown away if it is slow, adds words, drops any beyond
fillers and what you took back, changes a number or a "not", or sounds unlike what was heard. Those checks are rough: they can refuse a good fix, and a
wrong word that sounds like the right one gets through, so read before you send.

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
| see a sandbox port in your browser | `/sandbox serve 3000` | |

Removing or blocking also cuts connections that are already open. `*.example.com` matches subdomains only.

**Ports you open by number work as `localhost`.** With `--mac 3000,5432` (or `/sandbox mac 3000`, `ih allow
mac:3000`, or "Yes" to the prompt), `localhost:3000` in the sandbox is port 3000 on your Mac, for any protocol, so
documentation written for your machine just works. The agent can't also run its own server on that port.

Otherwise `localhost` is the sandbox itself. The agent runs `ih-forward <port>` to reach a service on your Mac:
with `--mac ask` that raises the question, and afterwards `localhost:<port>` is the service. `--mac all` doesn't
mirror every port by itself.

**Seeing what the agent runs.** `/sandbox serve 3000` makes `http://localhost:3000` on your Mac show port 3000
in the sandbox, so you can open the agent's dev server in your browser while the agent checks it with `curl`
from inside. If 3000 is already taken on your Mac, pick another: `/sandbox serve 3000 8080`. It lasts until you
quit or `/sandbox unserve 3000`. It listens on your Mac's loopback only and changes nothing about the
sandbox's own network: each connection is a `docker exec` into the sandbox, so a server there listening only
on `127.0.0.1` works too. Only you can turn it on; the agent is told to ask you. Bear in mind that a page you
open runs in your browser, outside the sandbox, with your browser's network and cookies for `localhost`.

Agents don't affect each other's rules, but saved lists (`always` / `ih allow`) are shared. Agents in the same
folder also share its files and the tools installed for that project.

## Docker and Kubernetes (read-only)

The agent sees neither by default. When a task needs them (find the Postgres container and its port, check why a
pod restarts) it calls `request_docker` or `request_kubernetes`, and you're asked:

```
Let the agent read your Docker, read-only?
  No · Yes, for 30 minutes · Yes, for 2 hours · Yes, until you quit
```

Afterwards `docker` and `kubectl` work in the sandbox as usual, for that long:

- **Docker:** list and inspect containers, images, networks and volumes; read logs, `top` and stats. Nothing that
  starts, stops, changes, copies files out of or execs into a container. `docker inspect` shows a container's
  environment, so a password set there (`POSTGRES_PASSWORD`) is visible: that is usually the point.
- **Kubernetes:** your own context names, so `kubectl --context work get pods` and `kubectl config use-context`
  work. Everything you can read, except Secrets; no exec, attach, port-forward or proxy, and no changes.

To connect to what it found, the agent still runs `ih-forward <port>` for the port a container publishes on your Mac.
A refused `docker exec` tells it so, and so does a command that gets *connection refused* on a localhost port that
isn't forwarded (small models otherwise give up there: see `eval/FINDINGS.md`).

| | Inside `ih` | When starting |
|---|---|---|
| give it now, without being asked | `/sandbox docker [minutes]`, `/sandbox kube [context,… \| minutes]` | `ih --docker on\|<minutes>`, `ih --kube all\|<context,…>` |
| take it back | `/sandbox docker off`, `/sandbox kube off` (or from the `/sandbox` menu) | |

How: your Docker socket and kubeconfig never enter the sandbox. A filter in pi's process on your Mac answers only
this grant's random token, passes reads (GET) on an allowlist and refuses the rest. For Kubernetes, `kubectl proxy
--context <name>` runs on your Mac with your own login (sign-in plugins included) and the filter sits in front of
it. When the time is up, or you quit, the filter closes and the sandbox's configs are removed. Every request is in
the log.

Your login still decides what can be read: a filter in front of an admin login is only as good as its rules. If
your cluster lets you, a service account with the built-in `view` role is stronger, because then the cluster
itself refuses changes. Container logs and pod logs can contain secrets of their own.

## MCP servers

An MCP server gives the agent tools for one of your services (GitLab, Jira, Confluence…). Inside `ih` it runs on
your Mac, not in the sandbox, so its token never reaches the agent: the agent only gets the tools, and you choose
whether each call asks you first.

**Writing one.** Ask the agent to write it in a project (any folder). It can test it inside the sandbox as usual;
give it a short-lived, read-only token for that, and revoke it afterwards. A tool that only reads should say so
(`annotations: { readOnlyHint: true }`); every other tool asks you on every call, whatever you choose below.

**Installing it.** In `ih`, in that folder, type `/mcp install` (or `ih mcp install <folder>` from your shell).

1. You're shown its files (and can read every one) and the command that starts it.
2. On Yes, a copy goes to `~/.ironharness/mcp/<name>/`, where the agent can never reach. What you saw is what
   runs: the agent can go on changing the original without changing what runs. Its npm packages are fetched
   fresh with install scripts off; a `node_modules` or `.env` from the project is never copied.
3. For each environment variable the code reads, you say what it is. A secret (`GITLAB_TOKEN`) is typed hidden and
   kept in the macOS Keychain; `policy.json` only records its name.
4. You pick which of its tools to turn on, whether calls **ask** (default), **tell** (a line in the chat) or are
   **allowed** quietly, and whether what it returns is **sensitive**.

A hosted server works too: `/mcp install https://…` (a token, if it needs one, is sent as a bearer header).

**Sensitive.** Once a sensitive server has returned something, this agent's internet narrows until you quit or
start `/new`: sites it already had keep working, and anything new asks you, saying the agent has read that data,
with no "always" option. This holds even with the internet set to `open`. The footer shows `read gitlab: new sites
ask`.

**Changing it.** If the original changes, `ih` says so at startup; `/mcp update <name>` shows the diff and asks.
Tools you haven't seen yet start off. `/mcp` is a menu for the rest (mode, sensitive, tools on and off, secrets,
restart, remove); `ih mcp` does the same from the shell.

| | Inside `ih` | From the shell |
|---|---|---|
| install from a folder (or URL) | `/mcp install [folder]` | `ih mcp install <folder>` |
| review changes and update | `/mcp update gitlab` | `ih mcp update gitlab` |
| ask / tell / allow | `/mcp ask gitlab` | `ih mcp ask gitlab` |
| sensitive or not | `/mcp sensitive gitlab on\|off` | `ih mcp sensitive gitlab on\|off` |
| set a secret | `/mcp secret gitlab GITLAB_TOKEN` | `ih mcp secret gitlab GITLAB_TOKEN` |
| remove (copy and secrets) | `/mcp remove gitlab` | `ih mcp remove gitlab` |

What to know: an installed server runs with your user's rights on your Mac, like any program you install. Read it
before saying yes, as you would a script from a colleague. It starts with a plain environment (`PATH`, `HOME` and
the like, plus its own settings and secrets), not your shell's. Its own network traffic goes straight from your Mac,
not through the sandbox's filter. Every call (server, tool, arguments) is in the log.

## Testing models with it

`eval/` runs real tasks through `ih` with real models and reports what passed and where runs got stuck, to tell a
model's limits from things IronHarness can help with. See `eval/README.md`.

## How it works

```
your Mac:  pi (login, model, sessions) ── proxy (your rules) ── internet
                 │ tools                    ▲
Docker:    sandbox ── internal network ── gate
```

- The sandbox is non-root, all capabilities dropped, read-only root, no network of its own, memory/CPU/pid limits.
- Your project is bind-mounted at its real path, so pasted paths work. Git hooks and config are read-only, so
  commits and branches work but `git remote add` and `git push -u` don't (do those yourself). A hooks folder set
  with `core.hooksPath` (husky) is read-only too, so switching to a branch with different hooks from inside the
  sandbox leaves the old ones in place. IronHarness adds a harmless `.git/commondir` file so git can't be redirected
  to another config.
- The Mac ignores letter case, which lets the sandbox write to a protected *file* under another spelling. Those
  files are also watched and put back within a fraction of a second, with a copy in `~/.ironharness/undone`. Adding
  a new remote or branch tracking from another terminal is left alone; other edits to git config while an agent is
  running are undone too (make them after quitting).
- Tools it installs (`npm -g`, `pip --user`, `uv tool`, `go`/`cargo install`) persist per project in
  `~/.ironharness/tools/projects/`.
- The only tools are `read`, `write`, `edit`, `bash`, `request_access`, `request_docker`, `request_kubernetes`,
  `history`, and the tools you turned on of MCP servers you installed (`mcp__<server>__<tool>`). Anything else is
  refused.
- `history` lets the agent look up earlier conversations about the same project: it searches, gets a few short lines
  back, and opens only the part it needs, so a small model isn't swamped. It returns what you and the agent said,
  not tool output, including from plain `pi` sessions in that folder. `"history": false` in `policy.json` turns it off.
- Settings: `~/.ironharness/policy.json` (allowed and blocked sites, shares, upload limit, dictation, limits, MCP
  servers).
- Work's internal sites (a public-looking name on a private address) are a question of their own, so a site can't
  quietly lead into your network. "Every agent from now on" saves the site under `network.lan`; add a wildcard there
  to cover them all, e.g. `"lan": ["*.corp.example.com"]`. Locked agents are never asked, only refused. A name that
  leads to your own computer is always refused.
- Certificates your Mac trusts beyond the public ones (your company's, installed by IT) are trusted in the sandbox
  and by MCP servers written in Node. For one that isn't in the Keychain, list its `.pem` file under
  `network.ca_certs`.
- Log: `~/.ironharness/log.jsonl`. One line per event, tagged with the agent and project: what each session started
  with, every command and file the agent used (not file contents), connections and your answers, shares, refusals
  and how much was sent to each site. Commands can contain secrets, so treat the log as private. It sits on your
  Mac and is not tamper-proof.

## Limits (honest)

- This guards against an eager agent making mistakes, not a determined attacker. A security review in this
  repository's history found real ways out that are now fixed; assume there are more. In particular the git
  protection is a patchwork (above): for work where running agent-written code on your Mac would be serious, give the
  agent a fresh clone and bring changes back by reviewing a diff.
- A site you allow can be sent anything the agent can read, up to the upload limit. The limit counts bytes per host
  name and per session, so it slows bulk copying and does not stop a leaked key or a short file.
- `--net open` includes other devices on your local network.
- pi itself runs on your Mac. The model can only act through the sandboxed tools, but that rests on pi behaving.
- The agent can change anything in the project, including things your Mac or editor later runs by itself:
  `package.json` scripts, `Makefile`, `.vscode/tasks.json`, other tools' config. Review before running or opening.
- The git protection covers the repository (and submodules) you start in, as they are when `ih` starts. A
  repository the agent creates, or one nested in a subfolder, isn't covered, and if the agent adds one to your index
  as a submodule, `git status` at the top will run its config too. Check `git status` output for new nested
  repositories before relying on it, or work from a fresh clone.
- Sites are filtered by host name; TLS isn't inspected. The upload limit is a tripwire, not a guarantee.
- What the model reads goes to your model provider.
- Sharing something new restarts the sandbox: background processes stop and `/tmp` is emptied.
- `.env` files inside the project are visible to the agent, as with any coding agent.

`npm test` runs unit tests and end-to-end tests (real pi and Docker, scripted model). The end-to-end tests are
skipped, not failed, when pi or Docker is missing, so check the skip count before trusting a pass.
