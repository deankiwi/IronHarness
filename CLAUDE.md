# IronHarness: notes for agents

- The git remote is named `github`, not `origin` (`git fetch github`, `github/main`). Backlog: `TODO.md`.
- `npm test` needs `pi` on the PATH, or the end-to-end tests skip. Claude's shell can miss it: put the `bin` folder
  of the nvm Node that has `pi` first (`ls ~/.nvm/versions/node/*/bin/pi`), then check the skip count.
- End-to-end tests: a folder that contains IronHarness's own home (`IRONHARNESS_HOME`, inside the test root) can
  never be shared. To test sharing, use a separate folder such as `<root>/elsewhere`, not the root.
- pi's own docs (settings, compaction, extensions) come with the installed package:
  `$(npm root -g)/@earendil-works/pi-coding-agent/docs/`. Read them there instead of searching the web.
- The newest pi version IronHarness is tested with is `NEWEST_TESTED` in `src/pi.js` (also "tested with" in the
  README). Newer pi shows an "out of date" pop-up. Raise it only after `/sandbox` has been checked on that version.
- Tools named `mcp__…` are treated by pi as MCP tools: it only activates them when the `--tools` list matches,
  which is why `ih` passes `mcp__*` (bin/ironharness.js). IronHarness's own `tool_call` guard is what limits them
  to servers you installed. Run inside a TUI with the mock model through tmux to check dialogs: a question ignores
  Enter for 0.7 s after it appears (SETTLE_MS), so pause before answering.
