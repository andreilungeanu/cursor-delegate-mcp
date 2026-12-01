import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import process from "node:process";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { AcpClient } from "../src/acp-client.js";
import { runDelegate } from "../src/delegate.js";
import { ScriptedAgent } from "./fixtures/scripted-control.mjs";
import { mkdtemp } from "./fixtures/temp-dir.mjs";

// Frames as grok 2.0.6 sent them: docs/grok-build-wire-2026-12-01.md.
const AGENT = fileURLToPath(new URL("./fixtures/scripted-agent.js", import.meta.url));
const SID = "9921122b-f476-425e-8353-e1fc06908a82";
const MODEL = "composer-2.5";
const modelOption = (current) => ({
  id: "model", name: "Model", category: "model", type: "select", currentValue: current,
  options: [{ value: "grok-4.7", name: "Grok 4.7" }, { value: MODEL, name: "Composer 2.5" }],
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
const PLAN_REQUEST_ID = 0;
const message = (text) => ({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });

const workspace = await mkdtemp(path.join(tmpdir(), "cursor-grok-wire-"));

// Runs one delegation against a scripted agent that answers setup as grok 2.0.6 does. onPrompt
// plays the turn and settles it with done(); every frame the bridge sent lands in agent.received.
async function delegate(args, onPrompt) {
  const agent = await ScriptedAgent.listen();
  const env = { ...process.env, SCRIPTED_AGENT_PORT: String(agent.port) };
  agent.onFrame = (frame) => {
    switch (frame.method) {
      case "initialize":
        return agent.reply(frame, { protocolVersion: 1, agentCapabilities: { loadSession: true, promptCapabilities: { image: true } } });
      case "session/new": return agent.reply(frame, { sessionId: SID, ...SESSION });
      case "session/load":
        return agent.fail(frame, -32603, "Path not found.", { detail: "The system cannot find the path specified. (os error 3)", code: "FS_NOT_FOUND" });
      case "session/set_model": return agent.reply(frame, {});
      case "session/set_mode": return agent.reply(frame, {});
      case "session/set_config_option":
        if (frame.params.configId === "model") return agent.reply(frame, { configOptions: [modelOption(frame.params.value)] });
        return agent.fail(frame, -32602, "Invalid params", `unknown config option: ${frame.params.configId}`);
      case "session/prompt":
        return onPrompt(agent, () => agent.reply(frame, { stopReason: "end_turn" }));
      default:
    }
  };
  try {
    return {
      out: await runDelegate({
        spec: "task", workspace, model: MODEL, handshakeMs: 15000, heartbeatMs: 0,
        clientFactory: (opts) => new AcpClient({ ...opts, spawnSpec: { command: process.execPath, args: [AGENT], options: { shell: false, env } } }),
        ...args,
      }),
      received: agent.received,
    };
  } finally {
    agent.exit(0);
  }
}

const say = (text) => (agent, done) => {
  agent.update(SID, message(text));
  done();
};

test("a default delegation completes when the agent has no fast option", async () => {
  const { out, received } = await delegate({}, say("done"));
  assert.equal(out.result, "done");
  assert.equal(out.protocolWarnings, undefined);
  assert.ok(received.some((f) => f.method === "session/set_config_option" && f.params.configId === "fast"));
});

test("fast on an agent with no fast option is reported and the turn still runs", async () => {
  const { out } = await delegate({ fast: true }, say("done"));
  assert.equal(out.result, "done");
  assert.deepEqual(out.protocolWarnings, [`model ${MODEL} has no fast option; the requested value was ignored`]);
});

test("a plan handed over in _x.ai/exit_plan_mode is the result, and the request is refused", async () => {
  const { out, received } = await delegate({ mode: "plan" }, (agent, done) => {
    agent.update(SID, message("Checking the workspace contents before planning."));
    agent.update(SID, { sessionUpdate: "tool_call", toolCallId: "t-plan", title: "CreatePlan" });
    const onFrame = agent.onFrame;
    agent.onFrame = (frame) => {
      if (frame.id !== PLAN_REQUEST_ID || frame.method) return onFrame(frame);
      agent.update(SID, { sessionUpdate: "tool_call_update", toolCallId: "t-plan", kind: "think", status: "completed", title: "CreatePlan" });
      done();
    };
    agent.send({ jsonrpc: "2.0", id: PLAN_REQUEST_ID, method: "_x.ai/exit_plan_mode", params: { sessionId: SID, toolCallId: "t-plan", planContent: PLAN } });
  });
  assert.equal(out.result, PLAN);
  assert.equal(out.resultSource, undefined);
  assert.equal(out.protocolWarnings, undefined);
  const answer = received.find((f) => f.id === PLAN_REQUEST_ID && !f.method);
  assert.equal(answer.result, undefined);
  assert.equal(answer.error.code, -32601);
});

test("what the agent says after handing a plan over follows the plan in the result", async () => {
  const { out } = await delegate({ mode: "plan" }, (agent, done) => {
    agent.update(SID, { sessionUpdate: "tool_call", toolCallId: "t-plan", title: "CreatePlan" });
    const onFrame = agent.onFrame;
    agent.onFrame = (frame) => {
      if (frame.id !== PLAN_REQUEST_ID || frame.method) return onFrame(frame);
      agent.update(SID, { sessionUpdate: "tool_call_update", toolCallId: "t-plan", status: "completed" });
      agent.update(SID, message("One open question: which Node version?"));
      done();
    };
    agent.send({ jsonrpc: "2.0", id: PLAN_REQUEST_ID, method: "_x.ai/exit_plan_mode", params: { sessionId: SID, planContent: PLAN } });
  });
  assert.equal(out.result, `${PLAN}\n\nOne open question: which Node version?`);
});

test("resuming a session the agent no longer has starts a fresh one and says why", async () => {
  const { out, received } = await delegate({ resumeSessionId: "00000000-0000-4000-8000-000000000000" }, say("done"));
  assert.equal(out.sessionId, SID);
  assert.equal(out.resumed, undefined);
  assert.deepEqual(out.protocolWarnings, [
    "resuming 00000000-0000-4000-8000-000000000000 failed, started a fresh session:"
      + " Path not found: The system cannot find the path specified. (os error 3)",
  ]);
  assert.ok(received.some((f) => f.method === "session/new"));
});
