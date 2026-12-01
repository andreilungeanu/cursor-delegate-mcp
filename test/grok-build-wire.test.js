import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import process from "node:process";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { AcpClient } from "../src/acp-client.js";
import { execFileSync } from "node:child_process";
import { runDelegate, sameDirectory } from "../src/delegate.js";
import { z } from "zod";
import { delegateOutputShape } from "./output-shapes.js";
import { ScriptedAgent } from "./fixtures/scripted-control.mjs";
import { mkdtemp } from "./fixtures/temp-dir.mjs";

// Frames as grok 2.0.6 sent them: docs/grok-build-wire-2026-12-01.md. The effort option is the
// one its bundled guide describes; no model on the probed account listed it.
const AGENT = fileURLToPath(new URL("./fixtures/scripted-agent.js", import.meta.url));
const SID = "9921122b-f476-425e-8353-e1fc06908a82";
const MODEL = "composer-2.5";
const modelOption = (current) => ({
  id: "model", name: "Model", category: "model", type: "select", currentValue: current,
  options: [{ value: "grok-4.7", name: "Grok 4.7" }, { value: MODEL, name: "Composer 2.5" }],
});
const effortOption = (current) => ({
  id: "reasoning_effort", name: "Effort", category: "thought_level", type: "select", currentValue: current,
  options: [{ value: "low" }, { value: "medium" }, { value: "high" }],
});
const SESSION = {
  modes: {
    currentModeId: "default",
    availableModes: [{ id: "default", name: "Agent" }, { id: "plan", name: "Plan" }, { id: "ask", name: "Ask" }],
  },
  models: { currentModelId: "grok-4.7", availableModels: [{ modelId: "grok-4.7" }, { modelId: MODEL }] },
  configOptions: [modelOption("grok-4.7")],
};
const PLAN = "---\nname: Hello World README\noverview: \"Add a README.\"\ntodos:\n  - id: write-readme\n    content: Create README.md\n    status: pending\nisProject: false\n---\n\n# Hello-world README plan\n\n1. Write README.md.";
const USAGE = { inputTokens: 47653, outputTokens: 364, totalTokens: 48017, cachedReadTokens: 32000, cacheCreationTokens: 0, reasoningTokens: 0, modelCalls: 3, numTurns: 3 };
const message = (text) => ({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
const sessionMeta = (cwd) => ({ "x.ai/sessionDetail": { sessionId: SID, kind: "build", cwd, currentModelId: "grok-4.7" } });

// Each model's settings and the values a Plus plan offers for them.
const ROWS = {
  "grok-4.7": { reasoning_effort: ["medium"], fast: ["false"], context: ["256k"] },
  [MODEL]: { fast: ["false"], context: [] },
};

// Answers a model selection, by the model option or session/set_model. The id may carry settings
// as model[setting=value,...]; result builds the reply for the model selected.
function answerModel(agent, frame, rows, result) {
  const id = frame.params.value ?? frame.params.modelId;
  const [, model, list] = /^([^[]+)(?:\[(.*)\])?$/.exec(id);
  const refuse = (detail) => agent.fail(frame, -32602, "Invalid params", detail);
  if (list !== undefined && !rows) return refuse(`Cannot use this model: ${id}. Available models: grok-4.7-medium, composer-2.5`);
  for (const [name, value] of (list ? list.split(",") : []).map((pair) => pair.split("="))) {
    const row = rows[model]?.[name];
    if (!row) return refuse(`model '${model}' has no setting '${name}'`);
    if (!row.includes(value)) return refuse(`setting '${name}' of model '${model}' has no value '${value}'${name === "context" ? "" : `; the row stays at '${row[0]}'`}`);
  }
  return agent.reply(frame, result(model));
}

const workspace = await mkdtemp(path.join(tmpdir(), "cursor-grok-wire-"));
const elsewhere = await mkdtemp(path.join(tmpdir(), "cursor-grok-wire-other-"));

// Runs one delegation against a scripted agent that answers setup as grok 2.0.6 does. onPrompt
// plays the turn and settles it with done(); every frame the bridge sent lands in received.
// load answers session/load, by default as a missing session; hasEffort adds the effort option;
// session replaces what session/new and session/load report; rows: null is an agent that takes no
// settings in a model id; modelFails is the error every model selection gets; echoEffort is the
// level the effort option reports whatever was set; reword refuses every id with settings in those words,
// and bareFails is the error the bare id then gets.
async function delegate(args, onPrompt, { load, hasEffort = false, echoEffort, promptMeta, session = SESSION, rows = ROWS, modelFails, reword, bareFails } = {}) {
  const agent = await ScriptedAgent.listen();
  const env = { ...process.env, SCRIPTED_AGENT_PORT: String(agent.port) };
  const options = (model, effort = "medium") => [modelOption(model), ...(hasEffort ? [effortOption(effort)] : [])];
  const reworded = (frame) => reword !== undefined && /\[/.test(frame.params.value ?? frame.params.modelId);
  agent.onFrame = (frame) => {
    switch (frame.method) {
      case "initialize":
        return agent.reply(frame, { protocolVersion: 1, agentCapabilities: { loadSession: true, promptCapabilities: { image: true } } });
      case "session/new": return agent.reply(frame, { sessionId: SID, ...session, _meta: sessionMeta(frame.params.cwd) });
      case "session/load":
        if (load) return agent.reply(frame, { ...session, _meta: sessionMeta(load(frame.params.cwd)) });
        return agent.fail(frame, -32603, "Path not found.", { detail: "The system cannot find the path specified. (os error 3)", code: "FS_NOT_FOUND" });
      case "session/set_model":
        if (modelFails) return agent.fail(frame, modelFails.code, modelFails.message, modelFails.data);
        if (reworded(frame)) return agent.fail(frame, -32602, "Invalid params", reword);
        return answerModel(agent, frame, rows, (model) => ({ currentModelId: model }));
      case "session/set_mode": return agent.reply(frame, {});
      case "session/set_config_option":
        if (frame.params.configId === "model") {
          if (modelFails) return agent.fail(frame, modelFails.code, modelFails.message, modelFails.data);
          if (reworded(frame)) return agent.fail(frame, -32602, "Invalid params", reword);
          if (bareFails) return agent.fail(frame, bareFails.code, bareFails.message, bareFails.data);
          return answerModel(agent, frame, rows, (model) => ({ configOptions: options(model) }));
        }
        if (hasEffort && frame.params.configId === "reasoning_effort") return agent.reply(frame, { configOptions: options(MODEL, echoEffort ?? frame.params.value) });
        return agent.fail(frame, -32602, "Invalid params", `unknown config option: ${frame.params.configId}`);
      case "session/prompt":
        return onPrompt(agent, () => agent.reply(frame, { stopReason: "end_turn", ...(promptMeta ? { _meta: promptMeta } : {}) }));
      default:
    }
  };
  const run = runDelegate({
    spec: "task", workspace, model: MODEL, handshakeMs: 15000, heartbeatMs: 0,
    clientFactory: (opts) => new AcpClient({ ...opts, spawnSpec: { command: process.execPath, args: [AGENT], options: { shell: false, env } } }),
    ...args,
  });
  try {
    return { out: await run, received: agent.received };
  } catch (error) {
    return { error, received: agent.received };
  } finally {
    agent.exit(0);
  }
}

const say = (text) => (agent, done) => {
  agent.update(SID, message(text));
  done();
};
const sent = (received, method) => received.filter((f) => f.method === method);
// The ids the bridge selected through the model option, and every other option it set.
const models = (received) => sent(received, "session/set_config_option").filter((f) => f.params.configId === "model").map((f) => f.params.value);
const optionsSet = (received) => sent(received, "session/set_config_option").filter((f) => f.params.configId !== "model").map((f) => [f.params.configId, f.params.value]);

// Sends an agent-to-bridge request mid-turn and runs then() once the bridge has answered it.
function ask(agent, id, method, params, then) {
  const onFrame = agent.onFrame;
  agent.onFrame = (frame) => {
    if (frame.id !== id || frame.method) return onFrame(frame);
    agent.onFrame = onFrame;
    then();
  };
  agent.send({ jsonrpc: "2.0", id, method, params });
}

test("a default delegation selects the model at its standard tier, and sets the mode", async () => {
  const { out, received } = await delegate({}, say("done"));
  assert.equal(out.result, "done");
  assert.equal(out.protocolWarnings, undefined);
  assert.deepEqual(models(received), [`${MODEL}[fast=false]`]);
  assert.deepEqual(optionsSet(received), []);
  assert.deepEqual(sent(received, "session/set_model"), []);
  assert.deepEqual(sent(received, "session/set_mode").map((f) => f.params.modeId), ["default"]);
});

test("mode agent goes out as the id the agent lists for it", async () => {
  const modeOf = async (mode) => sent((await delegate({ mode }, say("done"))).received, "session/set_mode").map((f) => f.params.modeId);
  assert.deepEqual(await modeOf("agent"), ["default"]);
  assert.deepEqual(await modeOf("plan"), ["plan"]);
  assert.deepEqual(await modeOf("ask"), ["ask"]);
});

test("a session opens and resumes with always-approve", async () => {
  const fresh = await delegate({}, say("done"));
  assert.equal(sent(fresh.received, "session/new")[0].params._meta.yoloMode, true);
  const resumed = await delegate({ resumeSessionId: SID }, say("done"), { load: (cwd) => cwd });
  assert.equal(resumed.out.resumed, true);
  assert.equal(sent(resumed.received, "session/load")[0].params._meta.yoloMode, true);
});

test("effort is checked against the options the selected model reports, then set", async () => {
  const { out, received } = await delegate({ effort: "high" }, say("done"), { hasEffort: true });
  assert.deepEqual(optionsSet(received), [["reasoning_effort", "high"]]);
  assert.deepEqual(out.effectiveEffort, { reasoning_effort: "high" });
});

test("effort a model lists no option for goes in the model id", async () => {
  const { out, received } = await delegate({ model: "grok-4.7", effort: "medium" }, say("done"));
  assert.equal(out.result, "done");
  assert.deepEqual(models(received), ["grok-4.7[reasoning_effort=medium,fast=false]"]);
  assert.deepEqual(out.effectiveEffort, { reasoning_effort: "medium" });
});

test("effort the account or the model does not offer fails before the prompt, in the agent's words", async () => {
  const pinned = await delegate({ model: "grok-4.7", effort: "high" }, say("done"));
  assert.equal(pinned.error.reason, "invalid-effort");
  assert.match(pinned.error.message, /setting 'reasoning_effort' of model 'grok-4\.7' has no value 'high'; the row stays at 'medium'/);
  assert.deepEqual(sent(pinned.received, "session/prompt"), []);
  const without = await delegate({ effort: "high" }, say("done"));
  assert.equal(without.error.reason, "invalid-effort");
  assert.match(without.error.message, /model 'composer-2\.5' has no setting 'reasoning_effort'/);
  assert.deepEqual(sent(without.received, "session/prompt"), []);
});

test("fast and context go in the model id when named", async () => {
  const { out, received } = await delegate({ model: "grok-4.7", fast: false, context: "256k" }, say("done"));
  assert.equal(out.result, "done");
  assert.equal(out.protocolWarnings, undefined);
  assert.deepEqual(models(received), ["grok-4.7[fast=false,context=256k]"]);
});

test("a fast tier or context size the account does not offer is left out with a warning", async () => {
  const { out, received } = await delegate({ model: "grok-4.7", effort: "medium", fast: true, context: "1m" }, say("done"));
  assert.equal(out.result, "done");
  assert.deepEqual(models(received), [
    "grok-4.7[reasoning_effort=medium,fast=true,context=1m]",
    "grok-4.7[reasoning_effort=medium,context=1m]",
    "grok-4.7[reasoning_effort=medium]",
  ]);
  assert.deepEqual(out.protocolWarnings, [
    "fast true was not applied: setting 'fast' of model 'grok-4.7' has no value 'true'; the row stays at 'false'",
    "context 1m was not applied: setting 'context' of model 'grok-4.7' has no value '1m'",
  ]);
  assert.deepEqual(out.effectiveEffort, { reasoning_effort: "medium" });
});

test("fast goes in the model id beside an effort set through the model's own option", async () => {
  const { out, received } = await delegate({ effort: "high", fast: false }, say("done"), { hasEffort: true });
  assert.deepEqual(models(received), [MODEL, `${MODEL}[fast=false]`]);
  assert.deepEqual(optionsSet(received), [["reasoning_effort", "high"]]);
  assert.deepEqual(out.effectiveEffort, { reasoning_effort: "high" });
  const at = (match) => received.findIndex(match);
  assert.ok(at((f) => f.params?.value === `${MODEL}[fast=false]`) < at((f) => f.params?.configId === "reasoning_effort"), "the model id goes first");
});

test("an effort the model's option does not list fails before any setting is sent", async () => {
  const { error, received } = await delegate({ effort: "bogus", context: "256k" }, say("done"), { hasEffort: true });
  assert.equal(error.reason, "invalid-effort");
  assert.match(error.message, /Accepted: \["low","medium","high"\]/);
  assert.deepEqual(models(received), [MODEL]);
});

test("the effort in force is read again after the model id is sent", async () => {
  const opened = { ...SESSION, models: { ...SESSION.models, currentModelId: MODEL }, configOptions: [modelOption(MODEL), effortOption("high")] };
  const { out, received } = await delegate({}, say("done"), { session: opened, hasEffort: true });
  assert.deepEqual(optionsSet(received), []);
  assert.deepEqual(out.effectiveEffort, { reasoning_effort: "medium" });
});

test("a set_model failure that is not a refused parameter fails the delegation", async () => {
  const { error, received } = await delegate({}, say("done"), { modelFails: { code: -32603, message: "Internal error" } });
  assert.match(error.message, /Internal error/);
  assert.deepEqual(sent(received, "session/prompt"), []);
  const withEffort = await delegate({ model: "grok-4.7", effort: "medium" }, say("done"), { modelFails: { code: -32603, message: "Internal error" } });
  assert.notEqual(withEffort.error.reason, "effort-options-unavailable");
});

test("an agent that takes no settings in a model id runs the plain model, with a warning for what was asked", async () => {
  const plain = await delegate({ model: "grok-4.7" }, say("done"), { rows: null });
  assert.equal(plain.out.result, "done");
  assert.equal(plain.out.protocolWarnings, undefined);
  const asked = await delegate({ fast: true, context: "256k" }, say("done"), { rows: null });
  assert.equal(asked.out.result, "done");
  assert.deepEqual(models(asked.received), [`${MODEL}[fast=true,context=256k]`, MODEL]);
  assert.equal(asked.out.protocolWarnings.length, 2);
  assert.match(asked.out.protocolWarnings[0], /^fast true was not applied: Cannot use this model/);
  assert.match(asked.out.protocolWarnings[1], /^context 256k was not applied: Cannot use this model/);
});

test("effort fails before the prompt on an agent that takes no settings in a model id", async () => {
  const { error, received } = await delegate({ model: "grok-4.7", effort: "high" }, say("done"), { rows: null });
  assert.equal(error.reason, "effort-options-unavailable");
  assert.deepEqual(sent(received, "session/prompt"), []);
});

test("a value that is not one token never reaches a model id", async () => {
  const context = await delegate({ model: "grok-4.7", context: "256k,fast=true]" }, say("done"));
  assert.deepEqual(models(context.received), ["grok-4.7[fast=false]"]);
  assert.deepEqual(context.out.protocolWarnings, ["context 256k,fast=true] was not applied: not a size label or a token count"]);
  const effort = await delegate({ model: "grok-4.7", effort: "medium,fast=true" }, say("done"));
  assert.equal(effort.error.reason, "invalid-effort");
  assert.deepEqual(models(effort.received), []);
});

test("a plan handed over in _x.ai/exit_plan_mode is the result, and the request is refused", async () => {
  const { out, received } = await delegate({ mode: "plan" }, (agent, done) => {
    agent.update(SID, message("Checking the workspace contents before planning."));
    agent.update(SID, { sessionUpdate: "tool_call", toolCallId: "t-plan", title: "CreatePlan" });
    ask(agent, 0, "_x.ai/exit_plan_mode", { sessionId: SID, toolCallId: "t-plan", planContent: PLAN }, () => {
      agent.update(SID, { sessionUpdate: "tool_call_update", toolCallId: "t-plan", kind: "think", status: "completed", title: "CreatePlan" });
      done();
    });
  });
  assert.equal(out.result, PLAN);
  assert.equal(out.resultSource, undefined);
  assert.equal(out.protocolWarnings, undefined);
  const answer = received.find((f) => f.id === 0 && !f.method);
  assert.equal(answer.result, undefined);
  assert.equal(answer.error.code, -32601);
});

test("what the agent says after handing a plan over follows the plan in the result", async () => {
  const { out } = await delegate({ mode: "plan" }, (agent, done) => {
    agent.update(SID, { sessionUpdate: "tool_call", toolCallId: "t-plan", title: "CreatePlan" });
    ask(agent, 0, "_x.ai/exit_plan_mode", { sessionId: SID, planContent: PLAN }, () => {
      agent.update(SID, { sessionUpdate: "tool_call_update", toolCallId: "t-plan", status: "completed" });
      agent.update(SID, message("One open question: which Node version?"));
      done();
    });
  });
  assert.equal(out.result, `${PLAN}\n\nOne open question: which Node version?`);
});

test("a question the agent asks through _x.ai/ask_user_question is handed back for a resume to answer", async () => {
  const questions = [{
    id: "scope", question: "Should the README only document the script?", multiSelect: false,
    options: [{ id: "readme_only", label: "README only", description: "" }, { id: "both", label: "README and hello.js", description: "" }],
  }];
  const { out, received } = await delegate({ mode: "plan" }, (agent, done) => {
    agent.update(SID, message("The scope is unclear."));
    agent.update(SID, { sessionUpdate: "tool_call", toolCallId: "t-ask", title: "ask_user_question" });
    ask(agent, 1, "_x.ai/ask_user_question", { sessionId: SID, toolCallId: "t-ask", questions, mode: "plan" }, () => {
      agent.update(SID, { sessionUpdate: "tool_call_update", toolCallId: "t-ask", status: "completed" });
      agent.update(SID, message("What would you like to clarify?"));
      done();
    });
  });
  assert.equal(out.result, "The scope is unclear.");
  assert.deepEqual(out.questions, [{ question: "Should the README only document the script?", options: ["README only", "README and hello.js"] }]);
  assert.equal(out.protocolWarnings, undefined);
  assert.deepEqual(received.find((f) => f.id === 1 && !f.method).result, { outcome: "chat_about_this", partial_answers: {} });
});

test("the agent's plan updates come back as todos, the newest list winning", async () => {
  const entry = (content, status) => ({ content, priority: "medium", status });
  const { out } = await delegate({}, (agent, done) => {
    agent.update(SID, { sessionUpdate: "plan", entries: [entry("Create hello.txt", "in_progress"), entry("Run node -v", "pending")] });
    agent.update(SID, { sessionUpdate: "plan", entries: [entry("Create hello.txt", "completed"), entry("Run node -v", "in_progress")] });
    agent.update(SID, message("stopped early"));
    done();
  });
  assert.deepEqual(out.todos, [
    { content: "Create hello.txt", priority: "medium", status: "completed" },
    { content: "Run node -v", priority: "medium", status: "in_progress" },
  ]);
  assert.deepEqual(out.todoProgress, { total: 2, completed: 1, inProgress: 1, pending: 0 });
  assert.equal(out.plan, undefined);
});

test("the prompt reply's usage is reported, and its model when it differs from the one asked", async () => {
  const same = await delegate({}, say("done"), { promptMeta: { modelId: MODEL, usage: USAGE } });
  assert.equal(z.object(delegateOutputShape).strict().safeParse(same.out).success, true);
  assert.deepEqual(same.out.usage, { inputTokens: 47653, outputTokens: 364, totalTokens: 48017, cachedReadTokens: 32000, cacheCreationTokens: 0, reasoningTokens: 0 });
  assert.equal(same.out.effectiveModel, undefined);
  const other = await delegate({}, say("done"), { promptMeta: { modelId: "grok-4.7", usage: USAGE } });
  assert.equal(other.out.effectiveModel, "grok-4.7");
});

test("resuming a session the agent no longer has starts a fresh one and says why", async () => {
  const { out, received } = await delegate({ resumeSessionId: "00000000-0000-4000-8000-000000000000" }, say("done"));
  assert.equal(out.sessionId, SID);
  assert.equal(out.resumed, undefined);
  assert.deepEqual(out.protocolWarnings, [
    "the agent has no session 00000000-0000-4000-8000-000000000000, so a fresh session was opened"
      + " without that earlier work.",
  ]);
  assert.equal(sent(received, "session/new").length, 1);
});

test("a resume the agent opens in another folder than the workspace is refused before the prompt", async () => {
  const { error, received } = await delegate({ resumeSessionId: SID }, say("done"), { load: () => elsewhere });
  assert.equal(error.reason, "resume-workspace-mismatch");
  assert.ok(error.message.includes(elsewhere) && error.message.includes(workspace), error.message);
  assert.deepEqual(sent(received, "session/prompt"), []);
});

test("a resume opened in the workspace written another way proceeds", async () => {
  const { out } = await delegate({ resumeSessionId: SID }, say("done"), { load: () => workspace + path.sep });
  assert.equal(out.resumed, true);
  assert.equal(out.result, "done");
});

test("with no model named, the agent's own model runs where the account lacks the default", async () => {
  const withoutDefault = { ...SESSION, models: { currentModelId: MODEL, availableModels: [{ modelId: MODEL }, { modelId: "grok-4.6" }] }, configOptions: [modelOption(MODEL)] };
  const { out, received } = await delegate({ model: undefined }, say("done"), { session: withoutDefault });
  assert.equal(out.result, "done");
  assert.equal(out.effectiveModel, MODEL);
  assert.deepEqual(models(received), [`${MODEL}[fast=false]`]);
});

test("with no model named, grok-4.7 is selected where the account has it", async () => {
  const onComposer = { ...SESSION, models: { ...SESSION.models, currentModelId: MODEL }, configOptions: [modelOption(MODEL)] };
  const { out, received } = await delegate({ model: undefined }, say("done"), { session: onComposer });
  assert.deepEqual(models(received), ["grok-4.7[fast=false]"]);
  assert.equal(out.effectiveModel, undefined);
});

test("with no model named, a resume keeps the model the session ran on and names it", async () => {
  const onComposer = { ...SESSION, models: { ...SESSION.models, currentModelId: MODEL }, configOptions: [modelOption(MODEL)] };
  const { out, received } = await delegate({ model: undefined, resumeSessionId: SID }, say("done"), { session: onComposer, load: () => workspace });
  assert.equal(out.resumed, true);
  assert.deepEqual(models(received), [`${MODEL}[fast=false]`]);
  assert.equal(out.effectiveModel, MODEL);
});

test("with no model named, a resume whose model the account no longer offers runs grok-4.7 and says so", async () => {
  const onRetired = { ...SESSION, models: { ...SESSION.models, currentModelId: "grok-4.5" } };
  const { out, received } = await delegate({ model: undefined, resumeSessionId: SID }, say("done"), { session: onRetired, load: () => workspace });
  assert.deepEqual(models(received), ["grok-4.7[fast=false]"]);
  assert.deepEqual(out.protocolWarnings, [`session ${SID} ran on grok-4.5, which this account does not offer, so grok-4.7 ran.`]);
});

test("a model the account lacks is refused when the caller named it", async () => {
  const grokOnly = { ...SESSION, models: { currentModelId: "grok-4.7", availableModels: [{ modelId: "grok-4.7" }] } };
  const { error, received } = await delegate({ model: MODEL }, say("done"), { session: grokOnly });
  assert.equal(error.reason, "unknown-model");
  assert.deepEqual(sent(received, "session/prompt"), []);
});

test("plan and ask leave the agent's plan updates out of the result", async () => {
  for (const mode of ["plan", "ask"]) {
    const { out } = await delegate({ mode }, (agent, done) => {
      agent.update(SID, { sessionUpdate: "plan", entries: [{ content: "Write README.md", priority: "medium", status: "pending" }] });
      agent.update(SID, message("planned"));
      done();
    });
    assert.equal(out.todos, undefined, mode);
    assert.equal(out.todoProgress, undefined, mode);
  }
});

test("what the agent said before handing a plan over, with no tool call between, stays out of the result", async () => {
  const { out } = await delegate({ mode: "plan" }, (agent, done) => {
    agent.update(SID, message("Planning the README now."));
    ask(agent, 0, "_x.ai/exit_plan_mode", { sessionId: SID, planContent: PLAN }, done);
  });
  assert.equal(out.result, PLAN);
});

test("effort on a session that opened on the model uses the options it opened with", async () => {
  const opened = { ...SESSION, models: { ...SESSION.models, currentModelId: MODEL }, configOptions: [modelOption(MODEL), effortOption("medium")] };
  const { out, received } = await delegate({ effort: "high" }, say("done"), { session: opened, hasEffort: true });
  assert.deepEqual(models(received), [`${MODEL}[fast=false]`]);
  assert.deepEqual(optionsSet(received), [["reasoning_effort", "high"]]);
  assert.deepEqual(out.effectiveEffort, { reasoning_effort: "high" });
});

test("a resume folder reported with the win32 long-path prefix is the workspace", { skip: process.platform !== "win32" }, async () => {
  const { out } = await delegate({ resumeSessionId: SID }, say("done"), { load: () => "\\\\?\\" + workspace });
  assert.equal(out.resumed, true);
});

test("a resume folder in another letter case or as a short name is the workspace", { skip: process.platform !== "win32" }, async () => {
  const resumedFrom = async (folder) => (await delegate({ resumeSessionId: SID }, say("done"), { load: () => folder })).out?.resumed;
  assert.equal(await resumedFrom(workspace.toUpperCase()), true);
  const short = execFileSync("cmd.exe", ["/d", "/s", "/c", `"for %I in ("${workspace}") do @echo %~sI"`], { encoding: "utf8", windowsVerbatimArguments: true }).trim();
  // A volume with short names off echoes the long path, and then there is nothing to tell apart.
  if (short.toLowerCase() !== workspace.toLowerCase()) assert.equal(await resumedFrom(short), true, short);
});

test("a win32 UNC folder with the long-path prefix is the same folder", { skip: process.platform !== "win32" }, () => {
  assert.equal(sameDirectory("\\\\?\\UNC\\no-such-host\\share\\dir", "\\\\no-such-host\\share\\dir"), true);
  assert.equal(sameDirectory("\\\\?\\UNC\\no-such-host\\share\\dir", "\\\\no-such-host\\share\\other"), false);
});

test("a refusal naming a setting the bridge did not send fails the delegation after one try", async () => {
  const modelFails = { code: -32602, message: "Invalid params", data: `model '${MODEL}' has no setting 'thinking'` };
  const { error, received } = await delegate({}, say("done"), { modelFails });
  assert.match(error.message, /has no setting 'thinking'/);
  assert.equal(models(received).length, 1);
  assert.deepEqual(sent(received, "session/prompt"), []);
});

test("settings refused in words the bridge does not know are left out once the bare id is accepted", async () => {
  const reword = "this plan has no fast tier";
  const { out, received } = await delegate({ fast: true }, say("done"), { reword });
  assert.equal(out.result, "done");
  assert.deepEqual(models(received), [`${MODEL}[fast=true]`, MODEL]);
  assert.deepEqual(out.protocolWarnings, [`fast true was not applied: ${reword}`]);
  const unasked = await delegate({}, say("done"), { reword });
  assert.equal(unasked.out.protocolWarnings, undefined);
  const effort = await delegate({ effort: "high" }, say("done"), { reword });
  assert.equal(effort.error.reason, "effort-options-unavailable");
  assert.match(effort.error.message, /refused composer-2\.5\[reasoning_effort=high,fast=false\] and accepted composer-2\.5 alone/);
  assert.deepEqual(sent(effort.received, "session/prompt"), []);
});

test("when the bare id is refused too, the first refusal is the error, and any other failure is its own", async () => {
  const refused = await delegate({ fast: true }, say("done"), { reword: "settings not accepted here", bareFails: { code: -32602, message: "Invalid params", data: "model is busy" } });
  assert.match(refused.error.message, /settings not accepted here/);
  assert.deepEqual(sent(refused.received, "session/prompt"), []);
  const broken = await delegate({ fast: true }, say("done"), { reword: "settings not accepted here", bareFails: { code: -32603, message: "Internal error", data: "disk full" } });
  assert.equal(broken.error.code, -32603);
  assert.match(broken.error.message, /disk full/);
});

test("a refused model selection that quotes no id is not taken for missing settings", async () => {
  const opened = { ...SESSION, models: { ...SESSION.models, currentModelId: MODEL } };
  const modelFails = { code: -32602, message: "Invalid params", data: "session is closed" };
  const { error, received } = await delegate({ fast: true }, say("done"), { session: opened, modelFails });
  assert.match(error.message, /session is closed/);
  assert.deepEqual(models(received), [`${MODEL}[fast=true]`, MODEL]);
  assert.deepEqual(sent(received, "session/prompt"), []);
});

test("the effort in force is reported after a model switch that named none", async () => {
  const { out, received } = await delegate({}, say("done"), { hasEffort: true });
  assert.deepEqual(models(received), [`${MODEL}[fast=false]`]);
  assert.deepEqual(optionsSet(received), []);
  assert.deepEqual(out.effectiveEffort, { reasoning_effort: "medium" });
});

test("an effort the model accepts and then reports otherwise comes back with a warning", async () => {
  const { out } = await delegate({ effort: "high" }, say("done"), { hasEffort: true, echoEffort: "low" });
  assert.deepEqual(out.effectiveEffort, { reasoning_effort: "low" });
  assert.deepEqual(out.protocolWarnings, ["effort high was not applied: the model reports low"]);
});

test("the text beside a question is what the agent said right before it, not an earlier tool's preamble or the plan", async () => {
  const questions = [{ id: "color", question: "Which color?", multiSelect: false, options: [{ id: "r", label: "Red", description: "" }] }];
  const { out } = await delegate({ mode: "plan" }, (agent, done) => {
    agent.update(SID, message("Reading files."));
    agent.update(SID, { sessionUpdate: "tool_call", toolCallId: "t-read", title: "read" });
    agent.update(SID, { sessionUpdate: "tool_call_update", toolCallId: "t-read", status: "completed" });
    agent.update(SID, { sessionUpdate: "tool_call", toolCallId: "t-plan", title: "CreatePlan" });
    ask(agent, 0, "_x.ai/exit_plan_mode", { sessionId: SID, toolCallId: "t-plan", planContent: PLAN }, () => {
      agent.update(SID, { sessionUpdate: "tool_call_update", toolCallId: "t-plan", status: "completed" });
      agent.update(SID, { sessionUpdate: "tool_call", toolCallId: "t-ask", title: "ask_user_question" });
      agent.update(SID, { sessionUpdate: "tool_call_update", toolCallId: "t-ask", status: "in_progress" });
      ask(agent, 1, "_x.ai/ask_user_question", { sessionId: SID, toolCallId: "t-ask", questions, mode: "plan" }, () => {
        agent.update(SID, { sessionUpdate: "tool_call_update", toolCallId: "t-ask", status: "completed" });
        agent.update(SID, message("What would you like to clarify?"));
        done();
      });
    });
  });
  assert.equal(out.result, PLAN);
  assert.deepEqual(out.questions, [{ question: "Which color?", options: ["Red"] }]);
});

test("a turn that ends on a question carries no warning about its closing words, and one copy of a repeated question", async () => {
  const questions = [{ id: "color", question: "Which color?", multiSelect: false, options: [{ id: "r", label: "Red", description: "" }] }];
  const turn = (lead) => (agent, done) => {
    if (lead) agent.update(SID, message(lead));
    agent.update(SID, { sessionUpdate: "tool_call", toolCallId: "t-ask", title: "ask_user_question" });
    ask(agent, 1, "_x.ai/ask_user_question", { sessionId: SID, toolCallId: "t-ask", questions, mode: "default" }, () => {
      ask(agent, 2, "_x.ai/ask_user_question", { sessionId: SID, toolCallId: "t-ask", questions, mode: "default" }, () => {
        agent.update(SID, { sessionUpdate: "tool_call_update", toolCallId: "t-ask", status: "completed" });
        done();
      });
    });
  };
  const silent = await delegate({}, turn());
  assert.deepEqual(silent.out.questions, [{ question: "Which color?", options: ["Red"] }]);
  assert.equal(silent.out.result, "");
  assert.equal(silent.out.resultSource, undefined);
  assert.equal(silent.out.protocolWarnings, undefined);
  const led = await delegate({}, turn("Let me ask."));
  assert.equal(led.out.result, "Let me ask.");
  assert.equal(led.out.resultSource, undefined);
  assert.equal(led.out.protocolWarnings, undefined);
});

test("a model id that carries settings of its own is refused", async () => {
  const { error, received } = await delegate({ model: "grok-4.7[fast=true]" }, say("done"));
  assert.equal(error.reason, "unknown-model");
  assert.match(error.message, /pass the bare id.* This agent offers: grok-4\.7, composer-2\.5\./);
  assert.deepEqual(models(received), []);
});

test("a resume of a session whose folder is gone says so, and not to resume there", async () => {
  const gone = path.join(elsewhere, "no-longer-here");
  const { error } = await delegate({ resumeSessionId: SID }, say("done"), { load: () => gone });
  assert.equal(error.reason, "resume-workspace-mismatch");
  assert.match(error.message, /no longer exists/);
  assert.doesNotMatch(error.message, /Resume it with workspace/);
});

test("a folder that no longer exists is the same folder with the win32 long-path prefix", { skip: process.platform !== "win32" }, () => {
  assert.equal(sameDirectory("\\\\?\\C:\\no-such-dir-for-this-test", "C:\\no-such-dir-for-this-test"), true);
  assert.equal(sameDirectory("C:\\NO-SUCH-DIR-FOR-THIS-TEST", "c:\\no-such-dir-for-this-test"), true);
});

test("background tasks still running when the turn ends are named in a warning", async () => {
  const task = (kind, id, command) => ({
    jsonrpc: "2.0", method: `_x.ai/${kind}`,
    params: { sessionId: SID, update: kind === "task_backgrounded" ? { sessionUpdate: kind, task_id: id, command } : { sessionUpdate: kind, task_snapshot: { task_id: id, command } } },
  });
  const turn = (finished) => (agent, done) => {
    agent.send(task("task_backgrounded", "t-build", "npm run build"));
    agent.send(task("task_backgrounded", "t-serve", "npm run serve"));
    for (const id of finished) agent.send(task("task_completed", id, "x"));
    agent.update(SID, message("started"));
    done();
  };
  const left = await delegate({}, turn(["t-build"]));
  assert.deepEqual(left.out.protocolWarnings, ["1 background task was still running when the turn ended and stopped with the agent: npm run serve"]);
  const none = await delegate({}, turn(["t-build", "t-serve"]));
  assert.equal(none.out.protocolWarnings, undefined);
});

// Grok Build 2.0.6 sends a refused write's diff first and its failed status in a later update.
test("a write the CLI refused is left out of the files reported, and a completed one is kept", async () => {
  const write = (agent, id, file, status, rawOutput) => {
    agent.update(SID, { sessionUpdate: "tool_call", toolCallId: id, title: "write" });
    agent.update(SID, { sessionUpdate: "tool_call_update", toolCallId: id, kind: "edit", content: [{ type: "diff", path: path.join(workspace, file), newText: "x" }] });
    agent.update(SID, { sessionUpdate: "tool_call_update", toolCallId: id, status, ...(rawOutput ? { rawOutput } : {}) });
  };
  const { out } = await delegate({ mode: "ask" }, (agent, done) => {
    write(agent, "t-refused", "refused.txt", "failed", { rejected: true });
    write(agent, "t-written", "written.txt", "completed");
    agent.update(SID, message("done"));
    done();
  });
  assert.deepEqual(out.filesReportedByEditTools, ["written.txt"]);
});

// A subagent's session reports on the same connection under its own session id (measured).
test("a subagent's session updates stay out of the turn, except the files it edits", async () => {
  const SUB = "3648786b-8e64-402d-a760-51cf63ea1e96";
  const progress = [];
  const { out } = await delegate({ onProgress: (m) => progress.push(m), progressThrottleMs: 0 }, (agent, done) => {
    agent.update(SID, { sessionUpdate: "plan", entries: [{ content: "Start the subagent", status: "in_progress" }, { content: "Run tests", status: "pending" }] });
    agent.update(SID, message("main answer"));
    agent.update(SUB, { sessionUpdate: "plan", entries: [{ content: "Write sub.txt", status: "completed" }] });
    agent.update(SUB, { sessionUpdate: "session_info_update", title: "subagent title" });
    agent.update(SUB, message(" SUBAGENT TEXT"));
    agent.update(SUB, { sessionUpdate: "tool_call", toolCallId: "s-write", title: "write" });
    agent.update(SUB, { sessionUpdate: "tool_call_update", toolCallId: "s-write", kind: "edit", status: "completed", content: [{ type: "diff", path: path.join(workspace, "sub.txt"), newText: "x" }] });
    done();
  });
  assert.equal(out.result, "main answer");
  assert.deepEqual(out.todoProgress, { total: 2, completed: 0, inProgress: 1, pending: 1 });
  assert.deepEqual(out.filesReportedByEditTools, ["sub.txt"]);
  assert.ok(!progress.some((m) => m.includes("SUBAGENT TEXT") || m.includes("sub.txt")), JSON.stringify(progress));
});

test("a session already on the model sends its plain id no second time when the agent takes no settings", async () => {
  const opened = { ...SESSION, models: { ...SESSION.models, currentModelId: MODEL }, configOptions: [modelOption(MODEL)] };
  const { out, received } = await delegate({}, say("done"), { session: opened, rows: null });
  assert.equal(out.result, "done");
  assert.deepEqual(models(received), [`${MODEL}[fast=false]`]);
  assert.deepEqual(sent(received, "session/set_model"), []);
});

test("mode agent goes out under its own name to an agent that lists no default mode", async () => {
  const session = { ...SESSION, modes: { currentModeId: "plan", availableModes: [{ id: "plan", name: "Plan" }, { id: "ask", name: "Ask" }] } };
  const { received } = await delegate({ mode: "agent" }, say("done"), { session });
  assert.deepEqual(sent(received, "session/set_mode").map((f) => f.params.modeId), ["agent"]);
});

test("an effort option that lists no levels fails the run as unavailable, before the prompt", async () => {
  const levels = { id: "reasoning_effort", name: "Reasoning effort", category: "thought_level", type: "select", currentValue: "medium", options: [] };
  const opened = { ...SESSION, models: { ...SESSION.models, currentModelId: MODEL }, configOptions: [modelOption(MODEL), levels] };
  const { error, received } = await delegate({ effort: "high" }, say("done"), { session: opened });
  assert.equal(error.reason, "effort-options-unavailable");
  assert.deepEqual(optionsSet(received), []);
  assert.deepEqual(sent(received, "session/prompt"), []);
});

test("the agent's plan updates raise todo progress in agent mode only", async () => {
  const progressIn = async (mode) => {
    const progress = [];
    await delegate({ mode, onProgress: (m) => progress.push(m), progressThrottleMs: 0 }, (agent, done) => {
      agent.update(SID, { sessionUpdate: "plan", entries: [{ content: "Step one", status: "in_progress" }, { content: "Step two", status: "pending" }] });
      agent.update(SID, message("done"));
      done();
    });
    return progress.filter((m) => /^todos? /.test(m));
  };
  assert.deepEqual(await progressIn("plan"), []);
  assert.deepEqual(await progressIn("ask"), []);
  assert.equal((await progressIn("agent")).length, 1);
});
