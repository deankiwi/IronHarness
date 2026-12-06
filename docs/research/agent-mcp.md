# Research: the pi agent + MCP gateway

Checked 2026-12-06 on the Pi 5 (aarch64, node 24). Tested end to end in `/tmp/claude-1000/`, without touching `~/.pi`. The spike scripts are in `agent-mcp-spike/`.

## TL;DR
- **The package has moved.** `@mariozechner/pi-coding-agent` (last 0.73.1) is deprecated. Use **`@earendil-works/pi-coding-agent`** (1.8.0, repo `earendil-works/pi`, maintained by badlogic and mitsuhiko). It needs node >= 22.19.
- **pi now has built-in MCP**, so the "pi avoids MCP" belief is out of date. It supports stdio and streamable HTTP (SSE is rejected), configured in `mcp.json`. No `mcp-call` bridge is needed.
- It works on the Pi with a fake LLM, an HTTP proxy, and an MCP server on the host. All three were verified (see "Spike").

## 1. pi coding agent

**Install:** `npm i -g --ignore-scripts @earendil-works/pi-coding-agent`. The binary is `pi`. Upstream's container docs use exactly this command. One dependency (`koffi`) has an install script; npm 11 skips it by default and pi still worked.

**State and config:** everything lives under one directory, `~/.pi/agent`, overridable with `PI_CODING_AGENT_DIR` or `--agent-dir`:
- Config files: `settings.json`, `models.json` (custom providers), `mcp.json`, `auth.json`, `mcp-auth.json`, `trust.json`, `models-store.json`, `AGENTS.md`, `SYSTEM.md`.
- Folders: `extensions/`, `skills/`, `prompts/`.
- Sessions are JSONL files under `sessions/--<cwd with / replaced by ->--/<ts>_<uuid>.jsonl`. They can be redirected with `PI_CODING_AGENT_SESSION_DIR` or `--session-dir`.

To persist chats, point `PI_CODING_AGENT_DIR` at a persistent state dir. **Keep the workspace path inside the sandbox stable** (for example `/workspace`), because sessions are keyed by cwd. Resume with `pi -c` (continue) or `pi -r` (pick a session).

Project files `.pi/settings.json` and `.pi/mcp.json` are gated by "project trust". Set `defaultProjectTrust` or pass `--no-approve`, so that a repo can't add its own MCP servers or extensions.

**Fake model:** use `models.json` with an OpenAI-compatible provider:
```json
{"providers":{"mock":{"baseUrl":"http://llm.cage.invalid/v1","api":"openai-completions","apiKey":"dummy",
  "compat":{"supportsDeveloperRole":false,"supportsReasoningEffort":false},
  "models":[{"id":"mock-1","contextWindow":32000,"maxTokens":4096}]}}}
```
Run it with `pi --provider mock --model mock-1`.
- Upstream sets `"defaultProvider"` and `"defaultModel"` in `settings.json`; I didn't check those keys.
- `agent-mcp-spike/mock.mjs` is a ~25-line SSE `/v1/chat/completions` mock. It scripts tool calls, which is enough to drive pi's real tools.
- pi-ai also ships an in-process `registerFauxProvider()`. The HTTP mock is better for us because it exercises the network path through the cage.

**Proxy:** the CLI installs undici `EnvHttpProxyAgent` globally, so it honours `HTTP_PROXY`, `HTTPS_PROXY` and `NO_PROXY`. Note that **even plain `http://` targets are tunnelled with `CONNECT`**, so the egress proxy must implement CONNECT.
- Set `PI_OFFLINE=1` to stop the pi.dev version check and model-catalog refreshes.
- Failed LLM calls are retried several times.

**Approval modes:** there are none. pi is always "yolo" and runs tools without asking; upstream says to put the safety boundary in a container. Gates are possible through extensions: the `tool_call` hook can return `{block:true}`, and there are `permission-gate.ts` and `confirm-destructive.ts` examples. Note the tool limits:
- `--tools`, `--exclude-tools` and `--no-mcp` restrict what's available.
- Print/RPC modes can't prompt. Use `pi -p … </dev/null`: stdin must be closed or `-p` hangs.

**Other modes:** `--mode json` and `--mode rpc` exist, which would be useful for a phone or web front end later.

## 2. MCP

**pi side** (`docs/mcp.md` in the package):
- Servers come from `$AGENT_DIR/mcp.json` (`{"mcpServers":{"x":{"url":".../mcp"}}}`).
- Tools are named `mcp__<server>__<tool>`.
- `exposure` controls how tools reach the model: `codemode` (the default; reached via a JS `codemode` tool), `deferred` (reached via `tool_search`), `direct`, or `hidden`. `toolExposure` sets this per tool.
- pi follows `tools/list_changed`. Withdrawn tools become unreachable.
- MCP calls go through the same extension `tool_call` hooks.

**Do not enforce policy in pi's `mcp.json`.** The agent can edit its own state dir. Policy has to live on the host, in the gateway and the egress proxy.

**Design:** sandbox → (egress proxy allows only `mcp.cage` and `llm.cage`) → host gateway at `/mcp` → upstream servers, which run on the host. The user toggles servers and tools on the gateway. The gateway filters `tools/list`, rejects `tools/call` for anything disabled, and sends `list_changed`.

**Existing gateways:**

**MCPJungle** (MPL-2.0, Go)
- The best off-the-shelf fit.
- Single binary that includes linux-arm64 and macOS. SQLite by default; no Docker needed.
- Upstreams can be stdio or HTTP.
- Its CLI can enable and disable tools at runtime. Tool groups give each client its own endpoint (`/v0/groups/<g>/mcp`). There is a beta dashboard.
- Unverified: whether it sends `list_changed`.

**1MCP** (`@1mcp/agent`, Apache-2.0, npm)
- An aggregator with presets, tag filters, and `?app=` scoped HTTP endpoints, plus hot reload.
- Telemetry is on by default; turn it off with `1mcp telemetry disable` or `DO_NOT_TRACK=1`.

**Others (poor fit):**
- **MetaMCP** (MIT): namespaces with tool-level toggles, but Docker and Postgres make it heavy for the Pi.
- **Docker MCP gateway:** needs Docker, so it's out for now.
- **sparfenyuk/mcp-proxy and supergateway:** transport bridges only (stdio↔HTTP), with no toggles.
- **TBXark/mcp-proxy** (Go): aggregates servers with static tool filters.

**Build our own:** it's small. `agent-mcp-spike/mcp-toy.mjs` is a stateless JSON-RPC server in about 20 lines, and pi talked to it fine. A real gateway would:
- use `@modelcontextprotocol/sdk` clients to reach the upstreams;
- serve `/mcp` with a per-tool allowlist file or UI;
- do live reload and send `list_changed`;
- write an audit log.

Estimate: a few hundred lines of node, owned and easy to tune for phone UX.

**Recommendation:** start with a small custom node gateway, because toggles and the audit log are the product. Use MCPJungle as the fallback or reference. Leave pi's own exposure at `direct`, or keep the `codemode` default, and put all enforcement on the host.

## Spike (verified on the Pi)
`mock.mjs` (LLM :18080) + `proxy.mjs` (CONNECT allowlist :18081 mapping `*.cage.invalid` → localhost) + `mcp-toy.mjs` (:18082), then:
```
PI_CODING_AGENT_DIR=… PI_OFFLINE=1 HTTP(S)_PROXY=http://127.0.0.1:18081 pi --provider mock --model mock-1 -p go </dev/null
```
Result:
- pi 1.8.0 connected to the MCP server through the proxy (initialize, tools/list, tools/call).
- The mock LLM called `mcp__toy__echo`, and pi printed `Tool said: toy echoed: hi`.
- The session JSONL was saved in the custom agent dir.
- Under 0.73 the same mock drove the built-in `bash` tool with no approval prompt.
