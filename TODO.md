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
