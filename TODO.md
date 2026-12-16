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

## Run commands on another computer over SSH

`~/.ssh` is refused, so the agent can't use your keys or SSH anywhere. Being able to run commands on another
machine would still be useful, as long as you approve each one.

- Keys stay on the Mac; the sandbox never sees them. A host-side helper runs `ssh host 'command'` for the agent.
- Ask for every command (show host and command), with maybe "always allow this command on this host".
- Only hosts you have listed; log everything like the network log.
- Look at what the network proxy and "services on the Mac" already do, and reuse that approach.

## Tab completion and help as you type

So nobody has to remember the commands and options.

- In the shell: `ih <tab>` lists commands and flags (`ih mcp <tab>`, `ih --kube <tab>` with your context names).
  Ship a zsh/bash completion script and install it with `ih setup` or similar.
- Inside `ih`: `/sandbox <tab>`, `/mcp <tab>` suggest their options (docker, kube, serve…, server names), with
  a one-line hint for each.

## MCP servers, approved by you and run on the Mac (wanted next)

There was an MCP gateway before the 2026-12-07 rewrite (`413c901`, `src/mcp/`); it went with the web panel.
Bring it back as part of the pi extension. The first one will be a GitLab server the agent writes in a project.

- `/mcp install` in `ih` (or the agent offers it): one prompt listing the files and command, then `ih` copies the
  server to `~/.ironharness/mcp/<name>/` (the agent can never reach it) and asks once for its token (Keychain).
  If the project copy changes later, `ih` shows the diff and asks before updating. The agent never edits code that
  runs on the Mac with your token.
- Per server: `ask` (every call shows server, tool and arguments; the default), `tell` (runs, a line in the chat),
  `allow`. Tools that change things (or don't say they're read-only) always ask.
- `sensitive: true`: once it has returned data in a session, that session is marked ("has read GitLab"), and any
  outside site not already allowed asks, saying so, with no "always".
- New tools from a server start off. Same approval path as the hot-reloaded extensions above.
