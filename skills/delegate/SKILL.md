---
name: delegate
description: >
  Ask Grok for its view or hand it coding work through the grok-delegate-mcp delegate
  tool. Use when the user says ask Grok or Composer what it thinks, get a second opinion
  from Grok, delegate or hand off to Grok or Composer, plan with Grok, resume a Grok
  session, or diagnose Grok delegation. Do not shell out to grok.
license: MIT
---

# Delegate to Grok

Call the grok-delegate-mcp `delegate` tool; never run `grok` from the shell.

## Write the brief

`spec` carries the whole task, inline:

- **Goal**: the outcome, precisely.
- **Scope**: the files and directories in play. Point at files to read or follow rather than
  pasting code; attach images and documents outside the repo with `contextFiles`.
- **Decisions**: what the user already settled, in their exact words.
- **Done when**: verifiable acceptance criteria, and the tests to run while it works. For `ask` and
  `plan`, the form and length of the answer.
- End by asking Grok to report any criterion it could not meet and any assumption it made.

`workspace` is the smallest existing directory that holds the task's files.

## Ask and compare

`mode: "ask"` answers a question or gives a second opinion; `result` is the answer. To compare
models, send the same brief in parallel calls, one `model` per call or another plugin's
`delegate` tool, then set the answers side by side with your own view. Check the claims that
matter before relaying them.

## Hand off the work

- `agent` implements.
- `plan`: `result` is the plan. Present it, wait for approval, then resume the session in
  `agent` mode with `resumeSessionId` and a `spec` such as "implement the approved plan" plus
  any changes.
- `questions` in a result means the agent stopped to ask before doing the work: resume with
  the same `mode` and the answers in `spec`.

Parallel runs that write need separate directories; otherwise run them one after another.

## After the run

1. Read `git status` and the git diff after every run, whatever the mode, and run the tests
   yourself when files changed. `filesReportedByEditTools` misses files written by shell commands.
2. `todoProgress` with `completed < total` means unfinished work, and `todos` lists it: resume
   rather than report done. Its absence means nothing.
3. `effectiveModel` names the model that ran when it is not the one asked for, or not
   `grok-4.7` when `model` was omitted. `effectiveEffort` is the level in
   force; report it rather than calling it the default.
4. If a criterion fails on a sound approach, resume the same session with the specific
   failure. For a wrong approach, or after two failed resumes, start a new session with a
   rewritten brief. After a resume, an absent
   `resumed` means that run had no prior context: send the full brief on the returned
   `sessionId`.
5. Report what changed and which criteria pass.

A failure arrives as `delegate failed [reason]: …`. Fix `invalid-spec`, `invalid-workspace`,
`unknown-model` and `invalid-effort` rather than retrying; every other reason, and any unfamiliar
field, is explained in [reference.md](reference.md).
