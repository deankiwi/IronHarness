# To do

Ideas for later, not planned work yet.

## Build on pi with hot-reloaded extensions

In plain pi you can write an extension, `/reload`, and use it straight away, often with the agent writing it.
Inside `ih`, extensions are off unless listed in `policy.json`, they must live under `~/.pi`, and the agent can
never touch `~/.pi`. That is deliberate: an extension runs on the Mac, outside the sandbox, so an agent that can
write one can escape.

- Check what works today: does `/reload` pick up edits to an extension listed in `policy.json`?
- Find a safe way to keep the workflow, for example:
  - the agent writes the extension in the project; you review it and run something like `ih ext install <file>`,
    which copies it into `~/.pi` and lists it (a human step between "agent wrote it" and "it runs on the Mac");
  - a dev mode where an extension runs inside the sandbox instead of on the Mac, for extensions that only add tools;
  - show a diff and ask before `/reload` loads a changed extension.
- `/mcp install` already does this for MCP servers (snapshot, review, copy into `~/.ironharness`, diff on
  update; see `src/mcp.js`): reuse that path rather than building a second one.

## Run commands on another computer over SSH

`~/.ssh` is refused, so the agent can't use your keys or SSH anywhere. Being able to run commands on another
machine would still be useful, as long as you approve each one.

- Keys stay on the Mac; the sandbox never sees them. A host-side helper runs `ssh host 'command'` for the agent.
- Ask for every command (show host and command), with maybe "always allow this command on this host".
- Only hosts you have listed; log everything like the network log.
- Look at what the network proxy and "services on the Mac" already do, and reuse that approach.

## From Dean's own backlog (moved here 17 Dec 2026)

Grouped by how soon Dean wanted them when they moved.

### Next
- IronHarness: work's internal sites should just work, with no JSON editing and no `--insecure`. #ironharness #work
  - Dean, 21 Dec: reaching an internal Confluence took a code fix, a hand-edited `network.lan` and `curl --insecure`. Too much work for someone setting up.
  - **Ask instead of refuse:** when a name resolves to a private address, show the usual question saying so ("confluence.example.com is on your work network: allow?"). "Always" saves it to `network.lan`. Locked mode still refuses. Never for addresses on this computer.
  - **Trust the Mac's certificates automatically:** the sandbox only trusts public CAs, so company sites fail TLS. At startup, export the certificates the Mac trusts beyond the defaults (IT-installed roots: `security trust-settings-export` for the admin and user domains, plus those certificates from the System keychain), add them to the sandbox's bundle and point `SSL_CERT_FILE`, `NODE_EXTRA_CA_CERTS`, `REQUESTS_CA_BUNDLE` and `GIT_SSL_CAINFO` at it. A `network.ca_certs` list of extra `.pem` files for anything the Keychain doesn't have.
  - **MCP servers on the Mac:** Node ignores the Keychain, so give them the same certificates (`NODE_EXTRA_CA_CERTS`, or `--use-system-ca`).
  - **Tell the agent not to use `--insecure`:** when TLS fails, it should stop and say which certificate is missing, not switch checks off.
  - **`ih doctor`:** for each site in `network.lan`, check it resolves and its certificate is trusted inside the sandbox, and say what to do if not.
- IronHarness: as easy to install and update as pi. #ironharness #work
  - Dean, 17 Dec: someone new should be able to paste one `curl … | bash` line and have it work. After that, `ih update` gets them everything.
  - **Install script** (`install.sh` in the repo; the repo is public, so curl can fetch it from GitHub): check for what's needed (Node, pi, Docker etc.) and say how to get anything missing; clone the latest release tag; run `npm link`; build the sandbox image; ask "Turn on Tab completion?" (and other optional extras); finish with `ih doctor`.
  - **`ih update`**: move to the newest release tag (stop if the folder has local changes); `ih build` only if `docker/` changed; refresh Tab completion if it's on; update pi if it's older than the tested version; finish with `ih doctor` and say what changed. Don't ask setup questions again. Instead, list short tips for optional things that are off or broken, e.g. "Tab completion is off: run `ih completion install`".
  - **Update notice**: at startup, check GitHub for a newer release tag (at most once a day, like the pi check) and say "IronHarness 0.5.0 is out: run `ih update`". `"updates": false` in `policy.json` turns it off, like the other checks.
  - Means tagging releases (`v0.4.0` …) from now on, so users get tested versions, not every push to main.
  - Today `ih update` gives a confusing "that's a pi command" message (`bin/ironharness.js:135`), and `ih updates` only reports.
- IronHarness README: a more accurate "In pictures" diagram. Show the Docker container and the proxy layer, and don't make it look like a locked box: a container shares the Mac's kernel, it isn't a VM (no need to explain that in the README). The simple one is fine for now (Dean, review 17 Dec). #ironharness
- IronHarness: clearer example when sharing a folder from `/sandbox`. #ironharness
  - The prompt says `Path to share (add " rw" to allow changes)`, with `~/Documents/notes` as the example (`src/extension.js:428`). It's unclear where "rw" goes. Show it in the example, e.g. `~/Documents/notes rw` for read and write, or just the path for read-only.
  - Also Tab-complete paths in that prompt: type `~/Doc` or end with `/`, press Tab, and see the folders there. It's a plain `ctx.ui.input` today, so check whether pi's input can do completion.
- IronHarness: Tab autocomplete in the terminal for `ih` (subcommands, flags, folder paths). #ironharness
  - There's no shell completion yet. Probably an `ih completion zsh` command that `ih doctor` or the README tells you to add to `~/.zshrc`.
- IronHarness: give dictation correction the text already in the prompt box, so a name or folder you typed helps fix what you then say. #ironharness
  - Today whisper.cpp (local) gets a vocabulary prompt; the optional correction model (`voice.correct`, `src/correct.js`) gets the transcript, vocabulary and recent messages, but not the prompt box. Send it as a spelling hint only, and feed its words into the vocabulary for whisper and `objection()` too.
- IronHarness bug: dictation sometimes types "(silence)" in brackets when nothing was said. #ironharness
  - `cleanTranscript` in `src/voice.js:26` already strips `[BLANK_AUDIO]` and lowercase `(silence)`, but not mixed case like `(Silence)` or `[Silence]`. Likely the cause: make it ignore case, and check what whisper actually printed.
- IronHarness: ask before the agent reads earlier conversations. #ironharness
  - Today the `history` tool (added 7 Dec, `src/history.js`) runs with no question asked. Instead, show a prompt like the network one (`src/extension.js:280`): No / Yes / Always for this project, with what it's searching for.
- IronHarness: when the agent gets "connection refused" (ECONNREFUSED / errno 111) on `localhost:<port>`, add a hint to the result: nothing is listening in the sandbox, so it may be on the user's Mac; run `ih-forward <port>` to ask for it. #ironharness
  - The agent's prompt already mentions `ih-forward` (`src/extension.js:44`), but it didn't make the link from the error. Bash results already get `[IronHarness]` lines added (`src/hold.js`), so append one there. Only when that port isn't already forwarded.
  - Seen 2026-12-15: an agent told Dean to run `ih-forward` himself. The hint must say "run it yourself with bash; it is not for the user". Likely confusion: the same prompt has `/sandbox serve`, which the *user* types. Label each one as "you run" or "the user types".
  - Test it on a weak local model (around 35B MoE, through an OpenAI-compatible server; see README "models.json") as well as a strong one. Weak models are the ones that get this wrong.
- IronHarness: approval modes for commands, switchable any time with one key (like Shift+Tab in Claude Code). #ironharness
  - Modes: ask for every command; auto-accept allowlisted commands; accept everything (needs a better name than "YOLO").
  - When asked, offer: yes once / yes for similar commands this session / always.
  - Hard part: chained commands (`&&`, `;`, pipes, `$(…)`) make it hard to say what "similar" means. Needs a lot of edge cases and tests.
- IronHarness: auto mode: a second LLM decides whether a command is fine to auto-accept, given some of the chat as context. #ironharness
  - Hard line to walk: if it flags too much it's unusable. Start lenient and tune it over time.
  - User picks which model does the judging.
