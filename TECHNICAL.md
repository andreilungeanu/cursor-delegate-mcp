# Technical reference

Details for integrators and contributors. For a quick start, see [README.md](README.md).

## Architecture

MCP host (orchestrator) → MCP `delegate` tool → this bridge → **cursor-agent** over ACP (stdio JSON-RPC).

The bridge auto-approves every permission request and returns named fields (`sessionId`, `filesReportedByEditTools`, optional `plan` and `todos`) instead of scraping stdout.

## `delegate` tool

Input fields are described in the tool schema. Result fields and failure reasons:
[skills/delegate/reference.md](skills/delegate/reference.md). Orchestration guidance is in
[skills/delegate/SKILL.md](skills/delegate/SKILL.md).

### Result envelope

Every tool returns its payload as one compact JSON text block and declares no MCP
`outputSchema`. Declaring one obliges the server to send the same object again as
`structuredContent`, and hosts that read both fields put both copies into the model's context.
`cancel`'s status vocabulary is published in its tool description instead. Invalid arguments, and
unknown input fields, are rejected by the MCP SDK before the tool runs.

### Other tools

- **`cancel`** — best-effort cancel of an in-flight delegation.
- **`doctor`** — setup diagnostics (see below).

## `doctor` tool

`doctor` reports what a diagnosis needs and lists what needs action in `warnings`; sections with
nothing to report are left out. It makes no model call.

| Field | Description |
| ----- | ----------- |
| `plugin.name` / `plugin.version` | Installed plugin, version read fresh on each call. |
| `client.name` / `client.version` | MCP client identity; `null` when the host sent none. |
| `client.protocolVersion` | MCP revision the host speaks: `2026-07-28`, or the 2025-era version it negotiated. Absent when unknown. |
| `agent.found` | Whether the launcher could be spawned at all. |
| `agent.command` | Resolved launcher command line, with `ACP_AGENT_COMMAND` / `ACP_AGENT_ARGS` applied. |
| `agent.version` | `--version` output, or `null`. `found: false` means it is not installed; `found: true` with a `null` version means it exists but did not answer — `agent.error` says why. |
| `agent.error` | Present only when `version` is `null` on a launcher that does exist, e.g. the probe timed out or `--version` exited non-zero. |
| `agent.latestVersion` | Present when `cursor-agent about` names a newer release than the installed one. |
| `auth.status` | `ok`, `logged-out` or `unknown`, from `cursor-agent status`. Probed only when `--version` answered. |
| `auth.plan` | Subscription tier from `cursor-agent about`. |
| `workspace` | `path` (the `workspace` argument, default the server's cwd), `exists`, `isDirectory`. |
| `env` | The launcher and timeout variables that are set, by name. Absent when none is. |
| `warnings` | One sentence per thing to act on: launcher missing or silent, not logged in, a newer CLI, a missing workspace, a failed handshake, a default model the account lacks. |

`deep: true` also opens an ACP session (start → initialize → newSession, bounded at 15 s) in the
workspace and adds:

| Field | Description |
| ----- | ----------- |
| `session` | `{ ok: true, modes }`, or `{ ok: false, error }` — not logged in, or a timeout. `modes` are the ids this agent offers for a new session. |
| `models.available` | The model ids this account offers. |
| `models.current` | The model a new session opens on; `null` when the agent reported none. |
| `models.default` / `models.defaultAvailable` | The model a delegation that names none asks for, and whether `available` holds it (`null` when the agent listed no models). |
| `models.currentModelOptions` | `{ id, name?, category?, values, currentValue? }[]` for `models.current` only — any other model needs a `set_model` this handshake does not send. |

Fields relayed verbatim from the agent are typed as unknown in the schema on purpose: doctor is
what you run when the agent is already misbehaving, so an odd value must read as a diagnostic,
not fail the call.

## ACP behavior (verified)

- **`parameterizedModelPicker`** in `initialize` enables standard-tier `composer-2.5` (`fast: false`). Without it, only the ~6× fast tier is offered.
- Model: `session/set_model` when the session did not open on the requested model.
  `session/set_config_option { configId: "fast", … }` unless the session opened on that model *and*
  at that tier — the tier is persisted per model, so the opening snapshot describes the requested
  model only when no `set_model` was needed. It is also sent whenever its reply is read: an
  `effort` to validate, or the routable `default` id. An absent value reads as a mismatch and
  sends. Two delegations on the same model and tier therefore send neither.
- `session/prompt` requires a content-block array `[{ type: "text", text }]`.
- **Effort**: config option ids and values differ per model and are known only once one is
  selected. `effort` is matched exactly against the selected model's live options and sent under
  the id that advertised that value. An option counts as effort when the agent marks it with ACP's
  `thought_level` category or, for an agent that sends no category, when its id or name says so
  (`effort`, `reasoning`, `reasoning_effort`, `thinking`, `thought_level`). Both effort failures
  happen before `session/prompt`.
- **Progress**: thinking, streamed response sentences, tool starts, todo-list changes and the turn
  title (`turn titled: …`) arrive as MCP progress notifications, or as the task's status message
  for an MCP task. The title labels concurrent delegations and is named in timeout errors; it is
  not returned in the result. While a turn runs, a `still working — <elapsed>, last agent frame
  <age> ago, running: <tool>` heartbeat is emitted, with `todo i/n: …` when todos are tracked.
  After the hard cap, stopping the agent takes up to 10 s more.
- `session/request_permission` → the broadest allow option by `kind` (`allow_always`, else `allow_once`); if neither is offered the request is answered `cancelled` rather than selecting a reject. `cursor/create_plan` → accepted/rejected by `mode` (`plan`/`ask` reject, `agent` accepts). `cursor/ask_question` is not implemented: cursor-agent never exposes AskQuestion over ACP and asks in prose instead.
- **Cross-process resume** via `session/load`; unknown ids fall back to a fresh session.
- **`filesReportedByEditTools`**: built solely from ACP `diff` content blocks in `tool_call_update`; no git inference.
- **Long runs**: when the client passes a progress token, the bridge sends a progress notification every 30 s and on agent activity. Copilot CLI restarts its 180 s tool-call timer on each notification, Claude Code its 30 min idle window, and MCP TypeScript SDK clients only with `resetTimeoutOnProgress`. Deadlines that ignore progress: Codex `tool_timeout_sec` (default 300 s), Antigravity `timeoutSeconds` (default 180 s), Claude Code `MCP_TOOL_TIMEOUT` (default about 28 h). The Codex plugin sets `tool_timeout_sec` to 21660 s, so a `CURSOR_DELEGATE_HARD_CAP_MS` above 6 h 1 min still ends at Codex's deadline. The Antigravity plugin likewise sets `timeoutSeconds` to 21660 s. Child exit fails fast with stderr.

## Environment variables

| Variable | Description |
| -------- | ----------- |
| `ACP_AGENT_COMMAND` | Override agent launcher command. |
| `ACP_AGENT_ARGS` | Override agent launcher args. |
| `CURSOR_DELEGATE_TRANSCRIPT` | Frames of raw ACP transcript to append to failure messages; unset = none. Contains prompts, tool inputs/outputs and agent messages — use it only when debugging the bridge itself. |
| `CURSOR_DELEGATE_HANDSHAKE_MS` | Handshake deadline (default 60 s). |
| `CURSOR_DELEGATE_HARD_CAP_MS` | Absolute delegation cap (default 6 h). |
| `ACP_E2E` | Set to `1` to run live e2e tests locally. |

## Source layout

| Path | Purpose |
| ---- | ------- |
| `src/server.js` | MCP server (`delegate`, `cancel`, `doctor`). |
| `src/delegate.js` | One delegation lifecycle. |
| `src/acp-client.js` | ACP client. |
| `src/request-router.js` | Permission, plan and todo routing. |
| `src/jsonrpc.js` | NDJSON JSON-RPC peer. |
| `src/spawn.js` | `cursor-agent acp` launcher resolution. |
| `src/session-supervisor.js` | Handshake and hard-cap timeouts. |
| `src/agent-reported-files.js` | Path normalization for `filesReportedByEditTools`. |
| `src/doctor.js` | Diagnostics. |
| `src/turn-state.js` | Per-turn accumulation and the `reset()` declaration replay applies. |
| `src/model-options.js` | Model config-option resolution (`effort`, `context`). |
| `src/proc.js` | Liveness check and process kill. |
| `src/shutdown.js` | Stops every agent, then exits, when the host goes away. |
| `src/tasks.js` | MCP tasks a `delegate` call is answered with. |
| `src/errors.js` | Reason-tagged errors. |
| `src/acp-enums.js` | ACP constants. |
| `src/version.js` | Version read from `package.json`. |
| `.claude-plugin/hooks.json`, `.claude-plugin/ensure-deps.mjs` | Claude/VS Code SessionStart dependency bootstrap. |
| `skills/` | Shared plugin skill for host orchestration. |
| `.mcp*.json`, `mcp_config.json` | Version-pinned host MCP server registrations. |
| `.claude-plugin/`, `.codex-plugin/`, `.antigravity-plugin/`, `.github/plugin/plugin.json` | Claude, Codex, Antigravity, and Copilot plugin manifests. |
| `.agents/plugins/`, `.github/plugin/marketplace.json` | Codex and Copilot marketplace catalogs. |

## Local development

```shell
npm ci
npm test
npm run test:pack
claude --plugin-dir .
claude plugin validate .
```

### Benchmarks

`benches/` measures the bridge's own work on a delegation with tinybench: whole `delegate` turns
through the real `AcpClient`, with cursor-agent replaced by an in-memory agent
(`benches/fake-agent.mjs`), plus the JSON-RPC framing and the turn state alone. `npm run bench`
times them locally. In CI, the `codspeed` workflow runs the same command under
[CodSpeed](https://app.codspeed.io/andreilungeanu/cursor-delegate-mcp) in CPU simulation mode
and reports each pull request's performance change against `main`. To measure locally the same
way, install the [CodSpeed CLI](https://codspeed.io/docs/cli) and run
`codspeed run -m simulation -- npm run bench`.

## Publishing (maintainers)

1. Public repo: [andreilungeanu/cursor-delegate-mcp](https://github.com/andreilungeanu/cursor-delegate-mcp)
2. Keep the package, lockfile, all plugin/marketplace manifests, and npm launcher pins synchronized.
3. Run the Codex plugin validator, `claude plugin validate .`, `npm test`, and `npm run test:pack`.
4. Complete the maintainer release gate, kept locally with the release checklist.
5. Tag the release and publish npm before publishing version-pinned plugin catalogs.

Optional discovery: OpenAI and GitHub plugin directories, the Claude community marketplace, MCP directories, and GitHub topics (`mcp`, `cursor`, `codex`, `copilot`, `claude-code`, `agent-client-protocol`).
