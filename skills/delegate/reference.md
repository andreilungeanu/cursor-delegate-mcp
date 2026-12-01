# delegate reference

What a result field or failure `reason` means and what to do next.

## Inputs

`model` takes the bare id the agent lists, such as `grok-4.7` or `composer-2.5`; a model's
settings go in `effort`, `fast` and `context`, never in the id. Omitted, a new session runs
`grok-4.7` where the account has it, else the model the session opens on; a resume keeps the
model the session ran on. `effectiveModel` names it when it is not `grok-4.7`. `doctor` with `deep: true` lists the ids this account offers.

`effort` is matched exactly against the levels the model offers this account. Values are
case-sensitive and differ per model and plan; some models have none. `fast` defaults to `false`,
the standard tier. `context` is the model's size label or a token count; do not pass it
speculatively. A fast tier or context size that is not on offer is left out with a
`protocolWarnings` entry and the run goes on; an effort that is not on offer fails.

`ask` runs no shell command and writes no file. `plan` refuses the write tool outside plan
files, while shell commands still run and can change files. Every session starts with
always-approve, and with cross-session memory off unless the server's environment sets
`GROK_MEMORY`. A `requirements.toml` pin overrides either switch.

`contextFiles` resolve against `workspace` but are not limited to it; paths outside it may
arrive unreadable on the agent side. Skipped files are reported in `protocolWarnings`.

## Result

| Field | Meaning |
| ----- | ------- |
| `result` | The final agent text: the whole stream for a tool-free turn, otherwise the text after the last tool call. In `plan`, the plan the agent handed over, then anything it said after it; in `ask`, the answer. When the agent stopped to ask, what it said before the question, with no `resultSource`. |
| `resultSource` | Absent on the happy path. `"pre-tool-fallback"`: no final message closed the turn, so `result` is the last message before the final tool call; read `protocolWarnings` before trusting it. `"none"`: no message, `result` is empty. A refusal is not a `resultSource` caveat: its text is the `result` and `stopReason` is set; judge by the diff. |
| `stopReason` | Present only when the turn did not end normally: a refusal, a cancel, or an output cap. |
| `sessionId` | Pass as `resumeSessionId` to continue. For a `delegate` run as an MCP task, the task id works too while this server process runs. |
| `resumed` | `true` only when a resume took. Absent after a fresh session or a resume that fell back; `protocolWarnings` then names the session the agent does not have. |
| `filesReportedByEditTools` | Files the agent's edit tools reported. Absent when none did, which does not mean nothing changed: shell edits leave no record. `git status` and the diff are authoritative. |
| `questions` | The agent's questions when it stopped to ask: `{question, options, multiSelect?}[]`, an option's description after a dash. The turn ended before the work; edits made earlier stay on disk. Answer by resuming with the same `mode` and the answers in `spec`; you are not limited to the options. A question asked in prose is in `result`. |
| `todoProgress` / `todos` | `agent` mode only: `{total, completed, inProgress, pending}` when the agent tracked todos. `todos` lists the items, `{content, priority, status}`, only when `completed < total`. Both absent is the normal case and means nothing. |
| `effectiveModel` | The model that ran, only when it differs from `model`, or from `grok-4.7` when `model` was omitted. |
| `effectiveEffort` | The effort level in force when the prompt went out, as the agent reported or accepted it, keyed by option id: `{"reasoning_effort": "high"}`. Absent when the model lists no effort option and none was set; never read absence as a level. |
| `usage` | Token counts for this turn: `inputTokens`, `outputTokens`, `totalTokens`, `cachedReadTokens`, `cacheCreationTokens`, `reasoningTokens`. |
| `cancelRequested` | A cancel was issued mid-run. Tells a clean finish from one where the agent ignored the cancel. |
| `protocolWarnings` | Non-fatal diagnostics: dropped or sanitized fields, a failed resume, a fast tier or context size that was not applied, an effort the model reported otherwise, skipped `contextFiles`, background tasks stopped with the agent at the end of the turn, an agent stop the bridge could not confirm. Read it whenever present. |

## Failures

Errors come back as `delegate failed [<reason>]: …`.

| Reason | Next step |
| ------ | --------- |
| `invalid-spec`, `invalid-workspace` | Fix the argument; nothing was spawned. |
| `unknown-model` | The agent does not offer `model`, or the id carries settings in brackets; the message names the ids on offer. Fix `model`. |
| `invalid-effort` | No prompt was sent. With `Accepted: [...]`, retry the named session with the complete original `spec` and a listed value. Otherwise the message says why, in the agent's words when it refused the level: omit `effort` or pass the level it names. |
| `effort-options-unavailable` | No prompt was sent. Retry the named session once with the complete original `spec`; if it repeats, run `doctor` and report it rather than guessing a value. |
| `resume-workspace-mismatch` | The session belongs to another folder and nothing ran. Resume it with the `workspace` the message names, or omit `resumeSessionId` to start fresh; when that folder no longer exists, start fresh. |
| `resume-failed` | The session could not be loaded and nothing was started. Retry, or omit `resumeSessionId` to start fresh. (A session the agent does not have is not this: it starts fresh with a `protocolWarnings` entry.) |
| `agent-error` | The agent returned a JSON-RPC error. Fix the argument if the message names one. |
| `hard-cap` | The 6 h cap elapsed. Resume the id in the message. |
| `spawn-failed` | The agent could not be started. Install Grok Build and run `grok login`; `doctor` shows the launcher resolution. |
| `agent-exit` | The agent process died; stderr is included. Resume once; run `doctor` if it repeats. |
| `handshake-timeout` | The agent wedged during setup. Resume the id if the message names one; otherwise, or if it repeats, run `doctor`. |

Timeout and exit failures also name the last tool call, the time since the last frame, the turn
title, todo progress, files reported edited and the `resumeSessionId`, plus a note if an earlier
resume had failed, meaning none of that work was in context.

## Running turns

The agent can send nothing while a shell command runs, so mid-turn silence is normal and is not
timed out. Only the 60 s setup deadline and the 6 h cap apply.

`cancel` is advisory and the agent may finish the turn. The session stays cancellable, so call
again with `force: true` to kill the process after a grace period; a force that cannot confirm
the exit reports `cancelled`. For an MCP task, the task id reaches only that task's turn; a
session id reaches every turn on the session.
