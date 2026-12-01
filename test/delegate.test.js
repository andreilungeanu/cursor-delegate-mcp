import { test } from "node:test";
import assert from "node:assert/strict";
import process from "node:process";
import path from "node:path";
import { EventEmitter } from "node:events";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { chmodSync, writeFileSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { z } from "zod";
import { AcpClient } from "../src/acp-client.js";
import { isChildAlive } from "../src/proc.js";
import { runDelegate as rawRunDelegate } from "../src/delegate.js";
import { delegateOutputShape } from "./output-shapes.js";

// Every result this suite produces is parsed against a strict copy of delegateOutputShape.
// Nothing else checks it: the shape is not declared to hosts, so a field added here but
// forgotten there would drift undocumented and no other test would notice.
const strictOutput = z.object(delegateOutputShape).strict();
const runDelegate = async (opts) => {
  const out = await rawRunDelegate(opts);
  strictOutput.parse(out);
  return out;
};

// A stub agent that completes an empty turn. Every factory below starts from this and
// overwrites only the methods its test exercises, so the ACP surface is declared once:
// adding a method to AcpClient means editing one place, not every stub.
function stubClient(sessionId = "sess") {
  const client = new EventEmitter();
  client.start = async () => {};
  client.initialize = async () => {};
  client.newSession = async () => ({ sessionId });
  client.setModel = async () => {};
  client.setConfigOption = async () => {};
  client.setMode = async () => {};
  client.prompt = async () => ({ stopReason: "end_turn" });
  client.getTranscript = () => "";
  client.stop = () => {};
  return client;
}

function thinkingFactory() {
  return () => {
    const client = stubClient("sess-think");
    client.prompt = async () => {
      client.emit("update", { update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "SECRET-THOUGHT: planning" } } });
      client.emit("update", { update: { sessionUpdate: "tool_call", toolCallId: "t1", title: "Edit File", kind: "edit", status: "pending" } });
      client.emit("update", { update: { sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed" } });
      client.emit("update", { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done" } } });
      return { stopReason: "end_turn" };
    };
    return client;
  };
}

function fakeFactory(opts) {
  return new AcpClient({
    ...opts,
    spawnSpec: {
      command: process.execPath,
      args: [fileURLToPath(new URL("./fixtures/fake-acp.js", import.meta.url))],
      options: { shell: false },
    },
  });
}

// A real spawn, not a stub emit: the crash this covers depends on where the frame is handled.
// A stub calling client.emit() from inside prompt() has its throw caught by the prompt promise
// and only fails that delegation. Off the wire the same throw runs in the readline callback,
// where nothing is awaiting it — an uncaught exception that takes the MCP server down.
function malformedContentFactory() {
  return new AcpClient({
    spawnSpec: {
      command: process.execPath,
      args: [fileURLToPath(new URL("./fixtures/malformed-content-acp.js", import.meta.url))],
      options: { shell: false },
    },
  });
}

for (const scenario of ["non-object", "blocks"]) {
  test(`malformed ACP ${scenario} cannot terminate the bridge process`, () => {
    const runner = fileURLToPath(new URL("./fixtures/malformed-frame-runner.js", import.meta.url));
    const child = spawnSync(process.execPath, [runner, scenario], { encoding: "utf8", timeout: 10000 });
    assert.equal(child.status, 0, child.stderr || child.error?.message);
    const out = strictOutput.parse(JSON.parse(child.stdout));
    assert.equal(out.result, "done");
    if (scenario === "blocks") {
      assert.deepEqual(out.filesReportedByEditTools, ["valid.txt"]);
      assert.equal(out.protocolWarnings.length, 1, "malformed blocks share one diagnostic");
      assert.match(out.protocolWarnings[0], /tool content.*dropped/);
    }
  });
}

// hardCapMs keeps the failure fast. Without the guard this test does not fail, it hangs: the
// throw escapes the readline callback, so the end_turn reply on the next line is never read and
// the turn runs to the cap — an hour on the default.
test("a tool_call_update whose content is an object is ignored, not fatal", async () => {
  const out = await runDelegate({ workspace: process.cwd(),
    spec: "task",
    clientFactory: malformedContentFactory,
    hardCapMs: 8000,
  });
  assert.equal(out.result, "done");
  // The frame named a path, but it arrived in a shape ACP does not define. Nothing is reported
  // rather than reaching into it, and the turn still completes.
  assert.equal(out.filesReportedByEditTools, undefined);
});

// A stub is enough here, unlike the tool_call_update case above: this frame does not throw where
// it arrives, it throws later in the result builder, which is reached identically however the
// frame was delivered. entries as a string is the shape that gets furthest — it has a .length,
// so it passes the emptiness guard and reaches the sanitizer's forEach.
function malformedPlanFactory() {
  const client = stubClient("sess-plan-bad");
  client.prompt = async () => {
    client.emit("update", { update: { sessionUpdate: "plan", entries: "not-an-array" } });
    client.emit("update", { update: { sessionUpdate: "agent_message_chunk", content: { text: "done" } } });
    return { stopReason: "end_turn" };
  };
  return client;
}

test("a plan frame whose entries is not an array is reported, not fatal", async () => {
  const out = await runDelegate({ workspace: process.cwd(), spec: "task", clientFactory: malformedPlanFactory });
  // The sanitizer exists so a malformed plan frame cannot fail the call after the work is done.
  // A non-array entries defeated it by throwing before it could report anything.
  assert.equal(out.result, "done");
  assert.ok(
    out.protocolWarnings?.some((w) => /plan entries dropped/i.test(w)),
    `expected a dropped-entries warning, got ${JSON.stringify(out.protocolWarnings)}`
  );
  assert.equal(out.todos, undefined);
  assert.equal(out.todoProgress, undefined);
});

// A stale non-terminal re-send for an already-completed tool call used to restart collection,
// demoting the collected final message to discardedResult and mislabeling it pre-tool-fallback.
function staleUpdateFactory() {
  const client = stubClient("sess-stale");
  client.prompt = async () => {
    client.emit("update", { update: { sessionUpdate: "tool_call", toolCallId: "t1", title: "Edit File", kind: "edit", status: "pending" } });
    client.emit("update", { update: { sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed" } });
    client.emit("update", { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "final" } } });
    client.emit("update", { update: { sessionUpdate: "tool_call_update", toolCallId: "t1", status: "in_progress" } });
    return { stopReason: "end_turn" };
  };
  return client;
}

test("a stale non-terminal update for a finished tool call keeps the final message", async () => {
  const out = await runDelegate({ workspace: process.cwd(), spec: "task", clientFactory: staleUpdateFactory });
  assert.equal(out.result, "final");
  assert.equal(out.resultSource, undefined);
  assert.equal(out.protocolWarnings, undefined);
});

// The prompt reply's _meta, where Grok Build names the model that served the turn and its usage.
function promptMetaFactory(meta) {
  return () => {
    const client = stubClient("sess-model");
    client.prompt = async () => {
      client.emit("update", { update: { sessionUpdate: "agent_message_chunk", content: { text: "ok" } } });
      return { stopReason: "end_turn", ...(meta === undefined ? {} : { _meta: meta }) };
    };
    return client;
  };
}

test("runDelegate reports effectiveModel when the agent serves a different model than requested", async () => {
  const out = await runDelegate({
    spec: "task", model: "composer-2.5", workspace: process.cwd(),
    clientFactory: promptMetaFactory({ modelId: "grok-4.7" }),
  });
  assert.equal(out.effectiveModel, "grok-4.7");
});

test("runDelegate omits effectiveModel when the agent confirms the requested model", async () => {
  const out = await runDelegate({
    spec: "task", model: "composer-2.5", workspace: process.cwd(),
    clientFactory: promptMetaFactory({ modelId: "composer-2.5" }),
  });
  assert.equal(out.effectiveModel, undefined);
});

for (const [label, meta] of [["no _meta", undefined], ["no model", {}], ["a model id that is not a string", { modelId: 7 }], ["an empty model id", { modelId: "" }]]) {
  test(`runDelegate omits effectiveModel when the prompt reply carries ${label}`, async () => {
    const out = await runDelegate({ spec: "task", workspace: process.cwd(), clientFactory: promptMetaFactory(meta) });
    assert.equal(out.effectiveModel, undefined);
    assert.equal(out.usage, undefined);
  });
}

test("runDelegate reports the numeric token counts of the prompt reply and nothing else from it", async () => {
  const out = await runDelegate({
    spec: "task", workspace: process.cwd(),
    clientFactory: promptMetaFactory({ usage: { inputTokens: 120, outputTokens: "9", totalTokens: 129, modelCalls: 3, cachedReadTokens: null } }),
  });
  assert.deepEqual(out.usage, { inputTokens: 120, totalTokens: 129 });
});

test("runDelegate omits usage when the prompt reply's usage holds no number", async () => {
  const out = await runDelegate({
    spec: "task", workspace: process.cwd(),
    clientFactory: promptMetaFactory({ usage: { inputTokens: "many", modelUsage: {} } }),
  });
  assert.equal(out.usage, undefined);
});

test("runDelegate returns assembled result for a fresh session", async () => {
  const out = await runDelegate({ spec: "do the thing", mode: "agent", workspace: process.cwd(), clientFactory: fakeFactory });
  assert.equal(out.stopReason, undefined);
  assert.equal(out.sessionId, "sess-1");
  assert.equal(out.result, "done");
  assert.equal(out.resultSource, undefined);
  assert.equal(out.resumed, undefined);
  assert.equal(out.plan, undefined);
  assert.deepEqual(out.filesReportedByEditTools, ["hello.txt"]);
});

test("runDelegate omits filesReportedByEditTools in plan mode when no diff events arrive", async () => {
  const out = await runDelegate({ spec: "draft a plan", mode: "plan", workspace: process.cwd(), clientFactory: fakeFactory });
  assert.equal(out.filesReportedByEditTools, undefined, "absence, not an empty list, means nothing was reported");
});

// session/new reports the model the session opened on; onSetModel gets each id selected through
// the model option, or through set_model when noModelOption makes the agent refuse that option.
function openedOnFactory(sessionId, currentModelId, availableIds, onSetModel, noModelOption = false) {
  return () => {
    const client = stubClient(sessionId);
    client.newSession = async () => {
      client.sessionModels = { currentModelId, availableModels: availableIds.map((modelId) => ({ modelId })) };
      return { sessionId };
    };
    client.setConfigOption = async (_sid, configId, value) => {
      if (noModelOption) throw rpcError(-32602, `Invalid params: unknown config option: ${configId}`);
      if (configId === "model") onSetModel(value);
      return {};
    };
    client.setModel = async (_sid, modelId) => { onSetModel(`set_model ${modelId}`); };
    return client;
  };
}

test("runDelegate picks only the standard tier when the session already opened on that model", async () => {
  const ids = [];
  await runDelegate({
    spec: "task", model: "composer-2.5", workspace: process.cwd(),
    clientFactory: openedOnFactory("sess-same", "composer-2.5", ["composer-2.5", "claude-sonnet-5"], (id) => ids.push(id)),
  });
  assert.deepEqual(ids, ["composer-2.5[fast=false]"]);
});

test("runDelegate selects the model in one call when the session opened on a different one", async () => {
  const ids = [];
  await runDelegate({
    spec: "task", model: "claude-sonnet-5", workspace: process.cwd(),
    clientFactory: openedOnFactory("sess-diff", "composer-2.5", ["composer-2.5", "claude-sonnet-5"], (id) => ids.push(id)),
  });
  assert.deepEqual(ids, ["claude-sonnet-5[fast=false]"]);
});

test("runDelegate selects the model through set_model on an agent without session/set_config_option", async () => {
  const ids = [];
  await runDelegate({
    spec: "task", model: "claude-sonnet-5", workspace: process.cwd(),
    clientFactory: () => {
      const client = openedOnFactory("sess-old", "composer-2.5", ["composer-2.5", "claude-sonnet-5"], (id) => ids.push(id))();
      client.setConfigOption = async () => { throw rpcError(-32601, "Method not found: session/set_config_option"); };
      return client;
    },
  });
  assert.deepEqual(ids, ["set_model claude-sonnet-5[fast=false]"]);
});

test("runDelegate selects the model through set_model on an agent without a model option", async () => {
  const ids = [];
  await runDelegate({
    spec: "task", model: "claude-sonnet-5", workspace: process.cwd(),
    clientFactory: openedOnFactory("sess-plain", "composer-2.5", ["composer-2.5", "claude-sonnet-5"], (id) => ids.push(id), true),
  });
  assert.deepEqual(ids, ["set_model claude-sonnet-5[fast=false]"]);
});

function rpcError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

test("runDelegate propagates a set_config_option failure that is not an unknown option", async () => {
  await assert.rejects(
    runDelegate({
      spec: "task", model: "composer-2.5", effort: "high", workspace: process.cwd(),
      clientFactory: () => {
        const client = stubClient("sess-cfg");
        client.setConfigOption = async () => { throw rpcError(-32603, "Internal error"); };
        return client;
      },
    }),
    (err) => err.reason === "agent-error" && /Internal error/.test(err.message)
  );
});

test("an error the agent answers with names the request and its JSON-RPC code", async () => {
  await assert.rejects(
    runDelegate({
      spec: "task", workspace: process.cwd(),
      clientFactory: () => {
        const client = fakeFactory({});
        const prompt = client.prompt.bind(client);
        // Not a block array, which the fake agent refuses with -32603 off the wire.
        client.prompt = (sessionId) => prompt(sessionId, "not blocks");
        return client;
      },
    }),
    (err) => {
      assert.equal(err.reason, "agent-error");
      assert.match(err.message, /^Internal error \(session\/prompt JSON-RPC -32603\)/);
      return true;
    },
  );
});

// Measured on gpt-5.4: reasoning accepts none|low|medium|high|extra-high, context 272k|1m.
// effort resolves against the list the reply echoes. noOptions models a reply carrying no list.
const vals = (...v) => v.map((value) => ({ value }));
const GPT_OPTIONS = [
  { id: "model", currentValue: "gpt-5.4" },
  { id: "reasoning", options: vals("none", "low", "medium", "high", "extra-high") },
  { id: "context", options: vals("272k", "1m") },
  { id: "fast", options: vals("true", "false") },
];
const GROK_OPTIONS = [
  { id: "model", currentValue: "grok-4.5" },
  { id: "effort", options: vals("low", "medium", "high") },
  { id: "fast", options: vals("true", "false") },
];
const GROK_46_OPTIONS = [
  { id: "model", currentValue: "grok-4.6" },
  { id: "effort", options: vals("low", "medium", "high", "xhigh") },
  { id: "fast", options: vals("true", "false") },
];
// Claude declares both at once: a boolean toggle and a level.
const CLAUDE_OPTIONS = [
  { id: "model", currentValue: "claude-sonnet-5" },
  { id: "thinking", options: vals("true", "false") },
  { id: "effort", options: vals("low", "medium", "high") },
];
// claude-haiku-4-5 declares only thinking.
const HAIKU_OPTIONS = [
  { id: "model", currentValue: "claude-haiku-4-5" },
  { id: "thinking", options: vals("true", "false") },
];
// Captured from grok-4.7: the id, name, category and values its effort option reported.
const GROK_47_OPTIONS = [
  { id: "model", currentValue: "grok-4.7" },
  {
    id: "reasoning_effort", name: "Effort", category: "thought_level", currentValue: "high",
    options: vals("low", "medium", "high", "xhigh"),
  },
  { id: "fast", options: vals("true", "false") },
];

function configFactory({ onSet, onPrompt, refuse = [], refusal = "Unknown model config option", invalid = [], options = GPT_OPTIONS, noOptions = false, opensWith }) {
  return () => {
    const client = stubClient("sess-cfg");
    if (opensWith) {
      client.newSession = async () => {
        client.sessionModels = { currentModelId: "composer-2.5", availableModels: [{ modelId: "composer-2.5" }] };
        client.configOptions = opensWith;
        return { sessionId: "sess-cfg" };
      };
    }
    client.setConfigOption = async (_sid, configId, value) => {
      if (refuse.includes(configId)) throw rpcError(-32602, `Invalid params: ${refusal}: ${configId}`);
      if (invalid.includes(configId)) throw rpcError(-32602, `Invalid params: Invalid value for ${configId}: ${value}`);
      onSet?.(configId, value);
      return noOptions ? undefined : { configOptions: options };
    };
    client.prompt = async () => {
      onPrompt?.();
      return { stopReason: "end_turn" };
    };
    return client;
  };
}

test("runDelegate asks the model for its options, then sends the effort the caller names", async () => {
  const seen = [];
  await runDelegate({
    spec: "task", model: "gpt-5.4", effort: "high",
    workspace: process.cwd(), clientFactory: configFactory({ onSet: (id, v) => seen.push([id, v]) }),
  });
  assert.deepEqual(seen, [["model", "gpt-5.4"], ["model", "gpt-5.4[fast=false]"], ["reasoning", "high"]]);
});

test("runDelegate writes no option when the caller omits them, and only re-reads the model's list", async () => {
  const seen = [];
  await runDelegate({
    spec: "task", model: "composer-2.5", workspace: process.cwd(),
    clientFactory: configFactory({
      onSet: (id) => seen.push(id),
      opensWith: GROK_47_OPTIONS,
    }),
  });
  assert.deepEqual(seen, ["model"]);
});

// Each way a model can advertise its effort option, and the id the value goes out under.
for (const [label, model, effort, options, id] of [
  ["the id grok declares", "grok-4.5", "high", GROK_OPTIONS, "effort"],
  ["the id grok declares, at xhigh", "grok-4.6", "xhigh", GROK_46_OPTIONS, "effort"],
  ["gpt's reasoning id, at extra-high", "gpt-5.4", "extra-high", undefined, "reasoning"],
  ["grok-4.7's reasoning_effort id", "grok-4.7", "xhigh", GROK_47_OPTIONS, "reasoning_effort"],
  ["the effort id, not a boolean thinking toggle", "claude-sonnet-5", "high", CLAUDE_OPTIONS, "effort"],
  ["a level the bridge has never seen", "future-model", "ultra", [{ id: "model", currentValue: "future-model" }, { id: "thought_level", options: vals("max", "ultra") }], "thought_level"],
  ["an option known by its thought_level category alone", "future-model", "deep", [{ id: "model", currentValue: "future-model" }, { id: "depth", name: "Depth", category: "thought_level", options: vals("shallow", "deep") }], "depth"],
  ["an id it knows, with no category", "future-model", "high", [{ id: "model", currentValue: "future-model" }, { id: "reasoning_effort", name: "Level", options: vals("low", "high") }], "reasoning_effort"],
  ["a name it knows, with no category", "future-model", "high", [{ id: "model", currentValue: "future-model" }, { id: "budget", name: "Effort", options: vals("low", "high") }], "budget"],
]) {
  test(`runDelegate sends effort under ${label}`, async () => {
    const seen = [];
    const out = await runDelegate({
      spec: "task", model, effort, workspace: process.cwd(),
      clientFactory: configFactory({ options, onSet: (cid, v) => seen.push([cid, v]) }),
    });
    assert.deepEqual(seen, [["model", model], ["model", `${model}[fast=false]`], [id, effort]]);
    assert.equal(out.stopReason, undefined);
  });
}

test("runDelegate rejects extra-high for grok before prompting and names exact accepted values", async () => {
  const seen = [];
  let prompts = 0;
  await assert.rejects(
    runDelegate({
      spec: "task", model: "grok-4.6", effort: "extra-high", workspace: process.cwd(),
      clientFactory: configFactory({
        options: GROK_46_OPTIONS,
        onSet: (id, v) => seen.push([id, v]),
        onPrompt: () => { prompts++; },
      }),
    }),
    (err) => {
      assert.equal(err.reason, "invalid-effort");
      assert.match(err.message, /Invalid effort "extra-high" for "grok-4\.6"/);
      assert.match(err.message, /Accepted: \["low","medium","high","xhigh"\]/);
      assert.match(err.message, /Resume with resumeSessionId sess-cfg/);
      return true;
    }
  );
  assert.deepEqual(seen, [["model", "grok-4.6"]], "the rejected value must not reach ACP");
  assert.equal(prompts, 0);
});

test("runDelegate refuses xhigh for gpt, whose top level is extra-high", async () => {
  let prompts = 0;
  await assert.rejects(
    runDelegate({
      spec: "task", model: "gpt-5.4", effort: "xhigh", workspace: process.cwd(),
      clientFactory: configFactory({ onPrompt: () => { prompts++; } }),
    }),
    (err) => {
      assert.equal(err.reason, "invalid-effort");
      assert.match(err.message, /Accepted: \["none","low","medium","high","extra-high"\]/);
      return true;
    }
  );
  assert.equal(prompts, 0);
});

test("runDelegate does not case-fold effort values", async () => {
  await assert.rejects(
    runDelegate({
      spec: "task", model: "gpt-5.4", effort: "EXTRA-HIGH", workspace: process.cwd(),
      clientFactory: configFactory({}),
    }),
    (err) => err.reason === "invalid-effort" && /Invalid effort "EXTRA-HIGH"/.test(err.message)
  );
});

// claude-haiku-4-5 declares only the boolean thinking. Exact true/false still work, while a
// level is rejected locally instead of being guessed or ignored.
test("runDelegate rejects a level for a boolean-only model before prompting", async () => {
  const seen = [];
  let prompts = 0;
  await assert.rejects(
    runDelegate({
      spec: "task", model: "claude-haiku-4-5", effort: "high", workspace: process.cwd(),
      clientFactory: configFactory({
        options: HAIKU_OPTIONS,
        onSet: (id, v) => seen.push([id, v]),
        onPrompt: () => { prompts++; },
      }),
    }),
    (err) => {
      assert.equal(err.reason, "invalid-effort");
      assert.match(err.message, /Accepted: \["true","false"\]/);
      return true;
    }
  );
  assert.deepEqual(seen, [["model", "claude-haiku-4-5"]]);
  assert.equal(prompts, 0);
});

test("runDelegate sends exact boolean effort to a boolean-only thinking option", async () => {
  const seen = [];
  await runDelegate({
    spec: "task", model: "claude-haiku-4-5", effort: "true", workspace: process.cwd(),
    clientFactory: configFactory({
      options: HAIKU_OPTIONS, onSet: (id, v) => seen.push([id, v]),
    }),
  });
  assert.deepEqual(seen, [["model", "claude-haiku-4-5"], ["model", "claude-haiku-4-5[fast=false]"], ["thinking", "true"]]);
});

// Opens on `openedOn` reporting `opensWith`, then answers every set with `options`, the set value
// written into its currentValue as a real reply echoes it. A set named in `bare` succeeds with no
// list; one named in `refuse` is the unknown-option rejection.
function effortReportFactory({ openedOn, opensWith, options, bare = [], refuse = [], onSet }) {
  return () => {
    const client = stubClient("sess-eff");
    let current = options;
    client.newSession = async () => {
      // No model list: validation is not under test, and an empty list skips it.
      client.sessionModels = { currentModelId: openedOn, availableModels: [] };
      client.configOptions = opensWith;
      return { sessionId: "sess-eff" };
    };
    client.setConfigOption = async (_sid, configId, value) => {
      if (refuse.includes(configId)) throw rpcError(-32602, `Invalid params: Unknown model config option: ${configId}`);
      onSet?.(configId, value);
      current = current.map((o) => (o.id === configId ? { ...o, currentValue: String(value) } : o));
      return bare.includes(configId) ? {} : { configOptions: current };
    };
    return client;
  };
}
// The case that misled a host into calling a run "default effort": no effort was sent, and the
// model ran at the level the agent had saved for it.
test("runDelegate reports the saved effort when effort is omitted, as the model selection lists it", async () => {
  const seen = [];
  const out = await runDelegate({
    spec: "task", model: "grok-4.7", workspace: process.cwd(),
    clientFactory: effortReportFactory({
      openedOn: "grok-4.7", opensWith: GROK_47_OPTIONS, options: GROK_47_OPTIONS,
      onSet: (id, v) => seen.push([id, v]),
    }),
  });
  assert.deepEqual(seen, [["model", "grok-4.7[fast=false]"]]);
  assert.deepEqual(out.effectiveEffort, { reasoning_effort: "high" });
});

test("runDelegate reports the effort value the agent echoes after setting it", async () => {
  const seen = [];
  const out = await runDelegate({
    spec: "task", model: "grok-4.7", effort: "xhigh", workspace: process.cwd(),
    clientFactory: effortReportFactory({
      openedOn: "grok-4.7", opensWith: GROK_47_OPTIONS, options: GROK_47_OPTIONS,
      onSet: (id, v) => seen.push([id, v]),
    }),
  });
  assert.deepEqual(seen, [["model", "grok-4.7[fast=false]"], ["reasoning_effort", "xhigh"]]);
  assert.deepEqual(out.effectiveEffort, { reasoning_effort: "xhigh" });
});

// The session opened on high; the effort reply confirmed nothing. Neither the stale high nor the
// requested xhigh is a fact about the turn.
test("runDelegate omits effectiveEffort when the effort reply carries no list", async () => {
  const out = await runDelegate({
    spec: "task", model: "grok-4.7", effort: "xhigh", workspace: process.cwd(),
    clientFactory: effortReportFactory({
      openedOn: "grok-4.7", opensWith: GROK_47_OPTIONS, options: GROK_47_OPTIONS, bare: ["reasoning_effort"],
    }),
  });
  assert.equal(out.effectiveEffort, undefined);
});

test("runDelegate reports the new model's effort after a model switch, not the opening snapshot's", async () => {
  const composer = [
    { id: "model", currentValue: "composer-2.5" },
    { id: "effort", currentValue: "low", options: vals("low", "high") },
  ];
  const seen = [];
  const out = await runDelegate({
    spec: "task", model: "grok-4.7", workspace: process.cwd(),
    clientFactory: effortReportFactory({
      openedOn: "composer-2.5", opensWith: composer, options: GROK_47_OPTIONS, onSet: (id, v) => seen.push([id, v]),
    }),
  });
  assert.deepEqual(seen, [["model", "grok-4.7[fast=false]"]]);
  assert.deepEqual(out.effectiveEffort, { reasoning_effort: "high" }, "composer's low says nothing about grok");
});

// A toggle beside a level: reporting only the level would read "high" for a turn whose thinking
// is off. Only recognized options with a string value are reported.
test("runDelegate reports every recognized effort option with a string value", async () => {
  const options = [
    { id: "model", currentValue: "claude-sonnet-5" },
    { id: "thinking", currentValue: "false", options: vals("true", "false") },
    { id: "effort", currentValue: "high", options: vals("low", "medium", "high") },
    { id: "reasoning", currentValue: 3, options: vals("low") },
    { id: "context", currentValue: "200k", options: vals("200k") },
  ];
  const out = await runDelegate({
    spec: "task", model: "claude-sonnet-5", workspace: process.cwd(),
    clientFactory: effortReportFactory({ openedOn: "claude-sonnet-5", opensWith: options, options }),
  });
  assert.deepEqual(out.effectiveEffort, { thinking: "false", effort: "high" });
});

test("runDelegate fails separately when a model rejects the effort option it advertised", async () => {
  let prompts = 0;
  await assert.rejects(
    runDelegate({
      spec: "task", model: "grok-4.5", effort: "high", workspace: process.cwd(),
      clientFactory: configFactory({
        options: GROK_OPTIONS, refuse: ["effort"], onPrompt: () => { prompts++; },
      }),
    }),
    (err) => {
      assert.equal(err.reason, "effort-options-unavailable");
      assert.match(err.message, /advertised option "effort" but rejected it/);
      return true;
    }
  );
  assert.equal(prompts, 0);
});

test("runDelegate does not require an option list when effort is omitted", async () => {
  let prompts = 0;
  await runDelegate({
    spec: "task", model: "composer-2.5", workspace: process.cwd(),
    clientFactory: configFactory({ noOptions: true, onPrompt: () => { prompts++; } }),
  });
  assert.equal(prompts, 1);
});

test("runDelegate preserves an agent rejection for an advertised exact effort", async () => {
  await assert.rejects(
    runDelegate({
      spec: "task", model: "gpt-5.4", effort: "high",
      workspace: process.cwd(), clientFactory: configFactory({ invalid: ["reasoning"] }),
    }),
    (err) => {
      assert.match(err.message, /Invalid value for reasoning: high/);
      assert.equal(err.reason, "agent-error");
      return true;
    }
  );
});

test("runDelegate leaves an existing reason alone and tags nothing without an rpc code", async () => {
  const factory = () => {
    const client = stubClient();
    client.start = async () => { throw new Error("spawn failed"); };
    return client;
  };
  await assert.rejects(
    runDelegate({ spec: "task", workspace: process.cwd(), clientFactory: factory }),
    (err) => {
      assert.equal(err.reason, undefined);
      return true;
    }
  );
  await assert.rejects(
    runDelegate({
      spec: "task", model: "no-such-model", workspace: process.cwd(),
      clientFactory: modelListFactory([{ modelId: "composer-2.5" }]),
    }),
    (err) => {
      assert.equal(err.reason, "unknown-model");
      return true;
    }
  );
});

// The id is assigned at session/new, before the model and config calls that raise this — so the
// session is live and resumable, and the hint used to be reserved for stalls and exits.
test("a failure after the session exists still names the id to resume", async () => {
  await assert.rejects(
    runDelegate({
      spec: "task", model: "no-such-model", workspace: process.cwd(),
      clientFactory: modelListFactory([{ modelId: "composer-2.5" }]),
    }),
    (err) => {
      assert.equal(err.reason, "unknown-model");
      assert.match(err.message, /Resume with resumeSessionId /);
      return true;
    }
  );
});

test("runDelegate surfaces the agent-assigned title as progress, not in the result", async () => {
  const progress = [];
  const factory = () => {
    const client = stubClient("sess-titled");
    client.prompt = async () => {
      client.emit("update", { update: { sessionUpdate: "session_info_update", title: "File Creator" } });
      client.emit("update", { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done" } } });
      return { stopReason: "end_turn" };
    };
    return client;
  };
  const out = await runDelegate({ spec: "task", workspace: process.cwd(), clientFactory: factory, onProgress: (m) => progress.push(m) });
  // The title is a live label (and timeout forensics); in the result it arrives too late to
  // help and has been measured contradicting the answer.
  assert.equal(out.sessionTitle, undefined);
  assert.ok(progress.includes("turn titled: File Creator"), `expected title progress line, got ${JSON.stringify(progress)}`);
  assert.equal(out.result, "done");
});

test("runDelegate reports why a failed resume started a fresh session", async () => {
  const factory = () => {
    const client = stubClient("sess-fresh");
    client.loadSession = async () => { throw rpcError(-32602, "Invalid params: Session old-id not found"); };
    return client;
  };
  const out = await runDelegate({
    spec: "task", resumeSessionId: "old-id", workspace: process.cwd(), clientFactory: factory,
  });
  assert.equal(out.sessionId, "sess-fresh");
  assert.equal(out.resumed, undefined);
  assert.ok(out.protocolWarnings.some((w) => /resuming old-id failed.*Session old-id not found/.test(w)));
});

test("runDelegate starts fresh when Grok Build reports the session's files missing", async () => {
  const factory = () => {
    const client = stubClient("sess-fresh");
    client.loadSession = async () => { throw Object.assign(rpcError(-32603, "Path not found: os error 3"), { dataCode: "FS_NOT_FOUND" }); };
    return client;
  };
  const out = await runDelegate({
    spec: "task", resumeSessionId: "old-id", workspace: process.cwd(), clientFactory: factory,
  });
  assert.equal(out.sessionId, "sess-fresh");
  assert.ok(out.protocolWarnings.some((w) => /resuming old-id failed, started a fresh session: Path not found/.test(w)));
});

// Falling back on *any* load failure ran the task in a fresh session, without the context the
// caller asked for, and reported it as a warning on a successful result.
test("runDelegate fails rather than starting fresh when a resume dies for another reason", async () => {
  let newSessions = 0;
  const factory = () => {
    const client = stubClient("sess-fresh");
    const origNew = client.newSession.bind(client);
    client.newSession = async (cwd) => { newSessions++; return origNew(cwd); };
    // A restore failure: -32603 carrying both "session" and a sentinel word, which a classifier
    // matching wording without the code would read as missing.
    client.loadSession = async () => {
      throw Object.assign(rpcError(-32603, 'Failed to load session "old-id": storage backend not found'), { method: "session/load" });
    };
    return client;
  };
  await assert.rejects(
    () => runDelegate({
      spec: "task", resumeSessionId: "old-id", workspace: process.cwd(), clientFactory: factory,
    }),
    (err) => {
      assert.equal(err.reason, "resume-failed");
      assert.ok(err.message.includes("storage backend not found (session/load JSON-RPC -32603)."), err.message);
      return true;
    }
  );
  assert.equal(newSessions, 0, "a failed resume must not silently spend a fresh session");
});

test("runDelegate returns the plan a plan-mode agent hands over, without its plan updates as todos", async () => {
  const out = await runDelegate({ spec: "draft a plan", mode: "plan", workspace: process.cwd(), clientFactory: fakeFactory });
  assert.equal(out.stopReason, undefined);
  assert.equal(out.result, "# Plan\n\n1. Create CHANGELOG.md\n\nplan ready");
  assert.equal(out.resultSource, undefined);
  assert.equal(out.protocolWarnings, undefined);
  assert.equal(out.todos, undefined);
  assert.equal(out.filesReportedByEditTools, undefined);
});

function planTurnFactory({ message, trailingTool = false }) {
  return () => {
    const client = stubClient("sess-plandetail");
    client.prompt = async () => {
      client.emit("update", { update: { sessionUpdate: "plan", entries: [{ content: "step", priority: "low", status: "pending" }] } });
      client.emit("update", { update: { sessionUpdate: "agent_message_chunk", content: { text: message } } });
      // A trailing tool call discards the message, so no final message closes the turn.
      if (trailingTool) {
        client.emit("update", { update: { sessionUpdate: "tool_call", toolCallId: "t1", title: "tool", status: "pending" } });
        client.emit("update", { update: { sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed" } });
      }
      return { stopReason: "end_turn" };
    };
    return client;
  };
}

// With no plan handed over, result is the agent's own message, whatever its shape.
for (const [shape, message] of [
  ["a full plan message", "Here is the plan in full. " + "Ship the change step by step with rationale. ".repeat(5)],
  ["a terse message", "plan ready"],
  ["a clarifying question", "Should the config format be TOML or JSON?"],
]) {
  test(`runDelegate returns ${shape} verbatim in plan mode`, async () => {
    const out = await runDelegate({
      spec: "plan it", mode: "plan", workspace: process.cwd(),
      clientFactory: planTurnFactory({ message }),
    });
    assert.equal(out.result, message, "result is the agent's own message");
    assert.equal(out.resultSource, undefined);
    assert.equal(out.todos, undefined);
  });
}

test("runDelegate falls back to the pre-tool preamble when a trailing tool leaves no final message", async () => {
  const out = await runDelegate({
    spec: "plan it", mode: "plan", workspace: process.cwd(),
    clientFactory: planTurnFactory({ message: "Reviewing the code.", trailingTool: true }),
  });
  assert.equal(out.result, "Reviewing the code.");
  assert.equal(out.resultSource, "pre-tool-fallback");
  assert.ok(out.protocolWarnings.some((w) => /never spoke again/.test(w)));
});

test("runDelegate does not fold reasoning (thinking) into the result", async () => {
  const progress = [];
  const out = await runDelegate({
    spec: "do the thing",
    mode: "agent",
    workspace: process.cwd(),
    clientFactory: thinkingFactory(),
    onProgress: (m) => progress.push(m),
  });
  assert.equal(out.result, "done");
  assert.ok(!out.result.includes("SECRET-THOUGHT"), "reasoning must not appear in the result");
  assert.ok(progress.some((m) => m.startsWith("thinking:")), "expected thinking progress");
  assert.ok(progress.some((m) => m.startsWith("running:")), "expected tool_call start progress");
});

test("runDelegate calls onProgress on agent message chunks and tool-call updates", async () => {
  const progress = [];
  const out = await runDelegate({
    spec: "do the thing",
    mode: "agent",
    workspace: process.cwd(),
    clientFactory: fakeFactory,
    onProgress: (msg) => progress.push(msg),
  });
  assert.equal(out.result, "done");
  assert.ok(progress.some((m) => m.includes("done")), "expected message-chunk progress");
  assert.ok(progress.some((m) => m.includes("editing hello.txt")), "expected tool-call progress");
});

const replayFactory = (updates) => () => {
  const client = stubClient("sess-replay");
  client.prompt = async () => {
    for (const update of updates) client.emit("update", { update });
    return { stopReason: "end_turn" };
  };
  return client;
};

const msgChunk = (text) => ({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
const thoughtChunk = (text) => ({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text } });
const toolCall = (toolCallId, status = "pending") => ({ sessionUpdate: "tool_call", toolCallId, title: "tool", status });
const toolUpdate = (toolCallId, status) => ({ sessionUpdate: "tool_call_update", toolCallId, status });

async function replayResult(updates) {
  return runDelegate({
    spec: "do the thing",
    mode: "agent",
    workspace: process.cwd(),
    clientFactory: replayFactory(updates),
  });
}

async function collectProgress(updates, opts = {}) {
  const progress = [];
  await runDelegate({
    spec: "do the thing",
    mode: "agent",
    workspace: process.cwd(),
    clientFactory: replayFactory(updates),
    onProgress: (m) => progress.push(m),
    ...opts,
  });
  return progress;
}

test("runDelegate joins streamed fragments into complete-sentence progress", async () => {
  const progress = await collectProgress([
    thoughtChunk("checking the call si"),
    thoughtChunk("tes in src/api. Then the tests"),
    msgChunk("Convert"),
    msgChunk("ing getUser to asy"),
    msgChunk("nc now. Updating expo"),
    msgChunk("rts next"),
  ]);
  assert.ok(progress.includes("thinking: checking the call sites in src/api."), "thought fragments joined at sentence boundary");
  assert.ok(progress.includes("Cursor: Converting getUser to async now."), "message fragments joined at sentence boundary");
  assert.ok(progress.includes("Cursor: Updating exports next"), "trailing buffer flushed at end of turn");
  assert.ok(!progress.some((m) => m.includes("asy") && !m.includes("async")), "no mid-word fragments emitted");
});

test("runDelegate splits cursor thought summaries that arrive with no separator", async () => {
  const progress = await collectProgress([
    thoughtChunk("This mismatch prevents the utility from receiving its expected input."),
    thoughtChunk("A concrete bug was identified in write-settings-conf."),
    thoughtChunk("The script only reads from standard input."),
  ]);
  assert.ok(progress.includes("thinking: This mismatch prevents the utility from receiving its expected input."), "first summary emits as its own line");
  assert.ok(!progress.some((m) => m.includes("input.A")), "no jammed sentence boundaries");
});

test("runDelegate throttles progress: newest sentence wins, middle ones drop", async () => {
  const progress = await collectProgress(
    [msgChunk("First point. Second point. Third point. ")],
    { progressThrottleMs: 60000 },
  );
  assert.ok(progress.includes("Cursor: First point."), "first sentence emits immediately");
  assert.ok(!progress.includes("Cursor: Second point."), "throttled middle sentence is dropped");
  assert.ok(progress.includes("Cursor: Third point."), "latest pending sentence flushes at end of turn");
});

test("runDelegate skips markdown structure in progress (tables, headings, fences, bullets)", async () => {
  const progress = await collectProgress([
    msgChunk("| Privileged ops | 23 bash sbin scripts |\n"),
    msgChunk("## Assessment\n"),
    msgChunk("```\ncode line\n```\n"),
    msgChunk("- bullet item\n"),
    msgChunk("The build script downloads binaries without checksums.\n"),
  ]);
  assert.ok(!progress.some((m) => m.includes("Privileged ops")), "table rows are not progress");
  assert.ok(!progress.some((m) => m.includes("Assessment")), "headings are not progress");
  assert.ok(!progress.some((m) => m.includes("bullet item")), "bullets are not progress");
  assert.ok(progress.includes("Cursor: The build script downloads binaries without checksums."), "prose still flows through");
});

test("runDelegate includes the tool location in running: progress when present", async () => {
  const progress = await collectProgress([
    { sessionUpdate: "tool_call", toolCallId: "t1", title: "Read File", kind: "read", status: "pending", locations: [{ path: "src/api/user.js" }] },
    { sessionUpdate: "tool_call", toolCallId: "t2", title: "grep", kind: "search", status: "pending", rawInput: {} },
  ]);
  assert.ok(progress.includes("running: Read File — src/api/user.js"), "location path shown");
  assert.ok(progress.includes("running: grep"), "bare label when the agent sends no location");
});

test("a multi-line tool title is reported as one line", async () => {
  // A terminal tool's title is the command the agent sent, and it sends a multi-line script
  // verbatim. Both readers of this take one line: the progress notification, and the "last tool
  // call" line a stall error carries.
  const title = ["npm run build", "  --workspace=api", "", "  --silent"].join("\n");
  const progress = await collectProgress([
    { sessionUpdate: "tool_call", toolCallId: "t1", title, kind: "execute", status: "pending" },
  ]);
  const line = progress.find((m) => m.startsWith("running: "));
  assert.ok(line, "the tool call must be reported");
  assert.ok(!/[\r\n]/.test(line), `the reported command must be one line, got ${JSON.stringify(line)}`);
  assert.equal(line, "running: npm run build --workspace=api --silent");
});

// cursor-agent's tool_call carries only the tool kind ("Terminal", "Edit File"); the command or
// path follows on the next tool_call_update for the same id. Frame shapes as measured in
// docs/improvement-research-2026-11-09.md (F2).
test("the command and path from a tool_call_update replace the generic tool_call title", async () => {
  const progress = await collectProgress([
    { sessionUpdate: "tool_call", toolCallId: "t1", title: "Terminal", kind: "execute", status: "pending", rawInput: {} },
    { sessionUpdate: "tool_call_update", toolCallId: "t1", title: "`npm test`", rawInput: { command: "npm test" } },
    { sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed" },
    { sessionUpdate: "tool_call", toolCallId: "t2", title: "Edit File", kind: "edit", status: "pending", rawInput: {} },
    { sessionUpdate: "tool_call_update", toolCallId: "t2", title: "Edit `src/a.js`", rawInput: { path: "src/a.js" }, locations: [{ path: "src/a.js" }] },
  ]);
  const running = progress.filter((m) => m.startsWith("running: "));
  assert.deepEqual(running, [
    "running: Terminal",
    "running: `npm test`",
    "running: Edit File",
    "running: Edit `src/a.js`",
  ], "each refresh reported once; the path is not repeated when the title already names it");
});

test("a late update from an earlier tool call does not relabel the newer one", async () => {
  const progress = await collectProgress([
    { sessionUpdate: "tool_call", toolCallId: "t1", title: "Terminal", kind: "execute", status: "pending" },
    { sessionUpdate: "tool_call", toolCallId: "t2", title: "Read File", kind: "read", status: "pending", locations: [{ path: "b.js" }] },
    { sessionUpdate: "tool_call_update", toolCallId: "t1", title: "`npm test`" },
  ]);
  const running = progress.filter((m) => m.startsWith("running: "));
  assert.deepEqual(running, ["running: Terminal", "running: Read File — b.js"]);
});

test("a timeout names the command from the tool_call_update as the last tool call", async () => {
  await assert.rejects(
    () => runDelegate({
      spec: "hang",
      workspace: process.cwd(),
      clientFactory: hangingFactory({
        emit: (client) => {
          client.emit("update", { update: { sessionUpdate: "tool_call", toolCallId: "t1", title: "Terminal", kind: "execute", status: "pending", rawInput: {} } });
          client.emit("update", { update: { sessionUpdate: "tool_call_update", toolCallId: "t1", title: "`npm test`", rawInput: { command: "npm test" } } });
        },
      }),
      handshakeMs: 10000,
      hardCapMs: 300,
      heartbeatMs: 0,
    }),
    (err) => {
      assert.equal(err.reason, "hard-cap");
      assert.match(err.message, /last tool call: `npm test`\./);
      return true;
    }
  );
});

test("the last tool call in a timeout error is capped like the progress line", async () => {
  const script = "python - <<'EOF'\n" + "print('x' * 80)\n".repeat(400) + "EOF";
  await assert.rejects(
    () => runDelegate({
      spec: "hang",
      workspace: process.cwd(),
      clientFactory: hangingFactory({
        emit: (client) => {
          client.emit("update", { update: { sessionUpdate: "tool_call", toolCallId: "t1", title: "Terminal", kind: "execute", status: "pending" } });
          client.emit("update", { update: { sessionUpdate: "tool_call_update", toolCallId: "t1", title: script } });
        },
      }),
      handshakeMs: 10000,
      hardCapMs: 300,
      heartbeatMs: 0,
    }),
    (err) => {
      const label = /last tool call: (.*?)\.(?: The agent| Resume|$)/s.exec(err.message)?.[1];
      assert.ok(label, err.message.slice(0, 300));
      assert.ok(label.startsWith("python - <<'EOF' print("), label.slice(0, 60));
      assert.ok(label.length <= 200, `label is ${label.length} chars`);
      return true;
    }
  );
});

test("runDelegate returns the complete stream when the turn uses no tools", async () => {
  const out = await replayResult([msgChunk("Code:\n"), msgChunk("```js\nrun();\n```")]);
  assert.equal(out.result, "Code:\n```js\nrun();\n```");
  assert.equal(out.resultSource, undefined);
});

test("runDelegate returns only text emitted after the final tool completes", async () => {
  const out = await replayResult([
    msgChunk("', '', raw, flags=re.DOTALL).strip()\n"),
    toolCall("edit-1"),
    msgChunk("text emitted while the tool is active"),
    toolUpdate("edit-1", "completed"),
    msgChunk("Updated `sbin/setup-llm` and validated it."),
  ]);
  assert.equal(out.result, "Updated `sbin/setup-llm` and validated it.");
  assert.equal(out.resultSource, undefined);
});

test("runDelegate discards text that is followed by another tool call", async () => {
  const out = await replayResult([
    msgChunk("Inspecting the implementation."),
    toolCall("read-1"),
    toolUpdate("read-1", "completed"),
    msgChunk("Found the likely issue; checking callers."),
    toolCall("search-1"),
    toolUpdate("search-1", "completed"),
    msgChunk("The callers are updated and tests pass."),
  ]);
  assert.equal(out.result, "The callers are updated and tests pass.");
  assert.equal(out.resultSource, undefined);
});

test("runDelegate waits for all active tools before collecting final text", async () => {
  const out = await replayResult([
    toolCall("read-1"),
    toolCall("read-2"),
    toolUpdate("read-1", "completed"),
    msgChunk("one tool is still active"),
    toolUpdate("read-2", "completed"),
    msgChunk("Both reads completed; here is the answer."),
  ]);
  assert.equal(out.result, "Both reads completed; here is the answer.");
  assert.equal(out.resultSource, undefined);
});

// This shape used to return "" with stopReason end_turn and no error. The discarded text is
// as often the whole answer as a preamble, so label it, warn, and return it.
test("runDelegate falls back to the last message when a tool call ends the turn", async () => {
  const out = await replayResult([
    msgChunk("I will make the edit."),
    toolCall("edit-1"),
    toolUpdate("edit-1", "completed"),
  ]);
  assert.equal(out.result, "I will make the edit.");
  assert.equal(out.resultSource, "pre-tool-fallback");
  assert.ok(out.protocolWarnings.some((w) => /never spoke again/.test(w)), "the fallback is disclosed");
});

test("runDelegate falls back to the answer, not the preamble, when both were discarded", async () => {
  const out = await replayResult([
    msgChunk("Inspecting the implementation."),
    toolCall("read-1"),
    toolUpdate("read-1", "completed"),
    msgChunk("The parser drops the trailing byte."),
    toolCall("verify-1"),
    toolUpdate("verify-1", "completed"),
  ]);
  assert.equal(out.result, "The parser drops the trailing byte.");
  assert.equal(out.resultSource, "pre-tool-fallback");
});

test("runDelegate warns rather than returning a bare empty success", async () => {
  const out = await replayResult([toolCall("edit-1"), toolUpdate("edit-1", "completed")]);
  assert.equal(out.result, "");
  assert.equal(out.resultSource, "none");
  assert.ok(out.protocolWarnings.some((w) => /without emitting any message/.test(w)));
});

test("runDelegate prefers a real final message over the fallback", async () => {
  const out = await replayResult([
    msgChunk("I will make the edit."),
    toolCall("edit-1"),
    toolUpdate("edit-1", "completed"),
    msgChunk("Edited the parser."),
  ]);
  assert.equal(out.result, "Edited the parser.");
  assert.equal(out.resultSource, undefined);
  assert.ok(!(out.protocolWarnings || []).some((w) => /never spoke again/.test(w)));
});

test("runDelegate keeps the final message when a duplicate terminal tool update arrives late", async () => {
  const out = await replayResult([
    toolCall("edit-1"),
    toolUpdate("edit-1", "completed"),
    msgChunk("Fixed the parser and added a regression test."),
    toolUpdate("edit-1", "completed"),
  ]);
  assert.equal(out.result, "Fixed the parser and added a regression test.");
  assert.equal(out.resultSource, undefined);
});

test("runDelegate preserves a legitimate code-only final response", async () => {
  const code = "```js\nexport const answer = 42;\n```";
  const out = await replayResult([
    toolCall("read-1"),
    toolUpdate("read-1", "completed"),
    msgChunk(code),
  ]);
  assert.equal(out.result, code);
  assert.equal(out.resultSource, undefined);
});

test("runDelegate survives a throwing onProgress callback", async () => {
  const out = await runDelegate({
    spec: "do the thing",
    mode: "agent",
    workspace: process.cwd(),
    clientFactory: fakeFactory,
    onProgress: () => { throw new Error("progress boom"); },
  });
  assert.equal(out.result, "done");
});

function trackingFactory(track) {
  return (opts) => {
    const client = fakeFactory(opts);
    const origPrompt = client.prompt.bind(client);
    client.prompt = async (sessionId, text) => {
      track.promptSessionId = sessionId;
      return origPrompt(sessionId, text);
    };
    return client;
  };
}

test("runDelegate resumes a persisted session via session/load", async () => {
  const knownId = "sess-resumed";
  const track = {};
  const out = await runDelegate({
    spec: "continue the task",
    mode: "agent",
    resumeSessionId: knownId,
    workspace: process.cwd(),
    clientFactory: trackingFactory(track),
  });
  assert.equal(out.sessionId, knownId);
  assert.equal(out.resumed, true);
  assert.equal(track.promptSessionId, knownId);
  assert.equal(out.stopReason, undefined);
  assert.equal(out.result, "done");
});

test("runDelegate falls back to a fresh session when session/load fails", async () => {
  const out = await runDelegate({
    spec: "start over",
    mode: "agent",
    resumeSessionId: "unknown",
    workspace: process.cwd(),
    clientFactory: fakeFactory,
  });
  assert.equal(out.resumed, undefined);
  assert.equal(out.sessionId, "sess-1");
  assert.notEqual(out.sessionId, "unknown");
  assert.equal(out.stopReason, undefined);
});

function replayHistoryFactory() {
  return (opts) => {
    const client = fakeFactory(opts);
    const origLoad = client.loadSession.bind(client);
    client.loadSession = async (sessionId, cwd) => {
      const res = await origLoad(sessionId, cwd);
      client.emit("update", {
        update: { sessionUpdate: "agent_message_chunk", content: { text: "PRIOR " } },
      });
      client.emit("update", {
        update: {
          sessionUpdate: "plan",
          entries: [{ content: "stale replayed plan", priority: "low", status: "pending" }],
        },
      });
      return res;
    };
    client.prompt = async () => {
      client.emit("update", {
        update: { sessionUpdate: "agent_message_chunk", content: { text: "NEW" } },
      });
      return { stopReason: "end_turn" };
    };
    return client;
  };
}

test("runDelegate resumed result excludes replayed session history", async () => {
  const out = await runDelegate({
    spec: "continue",
    mode: "agent",
    resumeSessionId: "sess-resumed",
    workspace: process.cwd(),
    clientFactory: replayHistoryFactory(),
  });
  assert.equal(out.resumed, true);
  assert.equal(out.result, "NEW");
  assert.ok(!out.result.includes("PRIOR "));
  assert.equal(out.plan, undefined);
});

function promptTextFactory(track) {
  return (opts) => {
    const client = fakeFactory(opts);
    const origPrompt = client.prompt.bind(client);
    client.prompt = async (sessionId, blocks) => {
      track.blocks = blocks;
      track.promptText = blocks.find((b) => b.type === "text")?.text;
      return origPrompt(sessionId, blocks);
    };
    return client;
  };
}

test("runDelegate sends only a text block when no contextFiles are given", async () => {
  const track = {};
  await runDelegate({ spec: "do it", mode: "agent", workspace: process.cwd(), clientFactory: promptTextFactory(track) });
  assert.deepEqual(track.blocks, [{ type: "text", text: "do it" }]);
});

test("runDelegate attaches contextFiles as resource_link blocks", async () => {
  const track = {};
  const out = await runDelegate({
    spec: "review these",
    mode: "agent",
    workspace: process.cwd(),
    contextFiles: ["package.json", path.join(process.cwd(), "src", "delegate.js")],
    clientFactory: promptTextFactory(track),
  });
  assert.equal(track.blocks[0].type, "text");
  const links = track.blocks.slice(1);
  assert.equal(links.length, 2);
  assert.deepEqual(links.map((l) => l.type), ["resource_link", "resource_link"]);
  assert.deepEqual(links.map((l) => l.name), ["package.json", "delegate.js"]);
  // Relative entries resolve against workspace, and both arrive as absolute file:// URIs.
  assert.ok(links.every((l) => l.uri.startsWith("file:///")), JSON.stringify(links));
  assert.match(links[0].uri, /\/package\.json$/);
  assert.equal(out.protocolWarnings, undefined);
});

test("runDelegate deduplicates contextFiles that resolve to the same path", async () => {
  const track = {};
  const abs = path.join(process.cwd(), "package.json");
  const out = await runDelegate({
    spec: "review these",
    mode: "agent",
    workspace: process.cwd(),
    contextFiles: ["package.json", "package.json", "./package.json", abs],
    clientFactory: promptTextFactory(track),
  });
  const links = track.blocks.slice(1);
  assert.equal(links.length, 1, "equivalent entries collapse to one link");
  assert.match(links[0].uri, /\/package\.json$/);
  assert.equal(out.protocolWarnings, undefined);
});

test("runDelegate deduplicates contextFiles that differ only by case", {
  skip: process.platform === "win32" ? false : "case-insensitive fs",
}, async () => {
  const track = {};
  const out = await runDelegate({
    spec: "review these",
    mode: "agent",
    workspace: process.cwd(),
    contextFiles: ["package.json", "PACKAGE.JSON"],
    clientFactory: promptTextFactory(track),
  });
  const links = track.blocks.slice(1);
  assert.equal(links.length, 1, "Win32 case variants must collapse to one link");
  assert.match(links[0].uri, /package\.json$/i);
  assert.equal(out.protocolWarnings, undefined);
});

test("runDelegate reports a missing contextFile instead of linking or failing", async () => {
  const track = {};
  const out = await runDelegate({
    spec: "review these",
    mode: "agent",
    workspace: process.cwd(),
    contextFiles: ["package.json", "no-such-file-here.txt"],
    clientFactory: promptTextFactory(track),
  });
  assert.equal(out.stopReason, undefined);
  assert.equal(track.blocks.length, 2, "the missing file must not be linked");
  assert.ok(out.protocolWarnings.some((w) => /contextFile skipped: 1 not found under .* — no-such-file-here\.txt/.test(w)));
});

// One warning for the whole batch, not one each: a wrong workspace misses every attachment at
// once, and a line apiece would repeat the same root for a single root cause.
test("runDelegate groups every missing contextFile into one warning", async () => {
  const track = {};
  const missing = Array.from({ length: 20 }, (_, i) => `missing-${String(i + 1).padStart(2, "0")}.js`);
  const out = await runDelegate({
    spec: "review these",
    mode: "agent",
    workspace: process.cwd(),
    contextFiles: ["package.json", ...missing],
    clientFactory: promptTextFactory(track),
  });
  assert.equal(track.blocks.length, 2, "only the real file is linked");
  assert.equal(out.protocolWarnings.length, 1, "20 missing files produce one warning, not 20");
  const [warning] = out.protocolWarnings;
  assert.match(warning, /^contextFiles skipped: 20 not found under /);
  for (const name of missing) assert.ok(warning.includes(name), `${name} is named`);
  // The workspace root is the diagnostic — stated once, not once per file.
  assert.equal(warning.split(process.cwd()).length - 1, 1, "the root appears exactly once");
});

test("runDelegate skips a contextFile that is a directory", async () => {
  const track = {};
  const out = await runDelegate({
    spec: "review these",
    mode: "agent",
    workspace: process.cwd(),
    contextFiles: ["src"],
    clientFactory: promptTextFactory(track),
  });
  assert.equal(track.blocks.length, 1);
  assert.ok(out.protocolWarnings.some((w) => /contextFile src skipped: not a file/.test(w)));
});

// Smallest valid PNG bytes; only the extension and the capability gate are under test.
const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64"
);

function imageCapableFactory(track, { image = true } = {}) {
  return (opts) => {
    const client = fakeFactory(opts);
    const origInit = client.initialize.bind(client);
    client.initialize = async () => {
      const res = await origInit();
      client.agentCapabilities = { promptCapabilities: { image } };
      return res;
    };
    const origPrompt = client.prompt.bind(client);
    client.prompt = async (sessionId, blocks) => {
      track.blocks = blocks;
      return origPrompt(sessionId, blocks);
    };
    return client;
  };
}

test("runDelegate sends an image contextFile inline when the agent accepts images", async () => {
  const imgPath = path.join(tmpdir(), `delegate-img-${process.pid}.png`);
  writeFileSync(imgPath, TINY_PNG);
  const track = {};
  try {
    const out = await runDelegate({
      spec: "look at this", mode: "agent", workspace: process.cwd(),
      contextFiles: [imgPath], clientFactory: imageCapableFactory(track),
    });
    assert.equal(track.blocks.length, 2);
    assert.equal(track.blocks[1].type, "image");
    assert.equal(track.blocks[1].mimeType, "image/png");
    assert.equal(track.blocks[1].data, TINY_PNG.toString("base64"));
    assert.equal(out.protocolWarnings, undefined);
  } finally {
    try { unlinkSync(imgPath); } catch {}
  }
});

test("runDelegate skips an unreadable image and continues with the remaining attachments", {
  skip: process.platform !== "win32" && process.getuid?.() === 0 ? "root bypasses file permissions" : false,
}, async () => {
  const imgPath = path.join(tmpdir(), `delegate-img-unreadable-${process.pid}.png`);
  writeFileSync(imgPath, TINY_PNG);
  let locker;
  let closed;
  const track = {};
  try {
    if (process.platform === "win32") {
      const script = fileURLToPath(new URL("./fixtures/lock-file.ps1", import.meta.url));
      // -File obeys the execution policy, and a default Windows client policy (Restricted) blocks
      // every script.
      locker = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script, imgPath], {
        stdio: ["pipe", "pipe", "pipe"], windowsHide: true, timeout: 10000,
      });
      closed = new Promise((resolve) => locker.once("close", resolve));
      await new Promise((resolve, reject) => {
        let stdout = "", stderr = "";
        locker.stdout.on("data", (chunk) => {
          stdout += chunk;
          if (stdout.includes("locked")) resolve();
        });
        locker.stderr.on("data", (chunk) => { stderr += chunk; });
        locker.once("error", reject);
        locker.once("exit", (code) => reject(new Error(`file locker exited ${code}: ${stderr}`)));
      });
    } else {
      chmodSync(imgPath, 0);
    }
    const out = await runDelegate({
      spec: "look at this", workspace: process.cwd(), contextFiles: [imgPath, "package.json"],
      clientFactory: imageCapableFactory(track), hardCapMs: 5000,
    });
    assert.equal(out.result, "done");
    assert.deepEqual(track.blocks.map((block) => block.type), ["text", "resource_link"]);
    assert.equal(track.blocks[1].name, "package.json");
    assert.equal(out.protocolWarnings.length, 1);
    assert.match(out.protocolWarnings[0], /contextFile .* skipped: could not read image/);
  } finally {
    if (locker) {
      locker.stdin.end("\n");
      await closed;
    } else {
      chmodSync(imgPath, 0o600);
    }
    unlinkSync(imgPath);
  }
});

test("runDelegate skips an image when the agent does not advertise image prompts", async () => {
  const imgPath = path.join(tmpdir(), `delegate-img-nocap-${process.pid}.png`);
  writeFileSync(imgPath, TINY_PNG);
  const track = {};
  try {
    const out = await runDelegate({
      spec: "look at this", mode: "agent", workspace: process.cwd(),
      contextFiles: [imgPath], clientFactory: imageCapableFactory(track, { image: false }),
    });
    // Silently sending it would vanish without error, so it must be dropped and reported.
    assert.equal(track.blocks.length, 1);
    assert.ok(out.protocolWarnings.some((w) => /does not accept image prompts/.test(w)));
  } finally {
    try { unlinkSync(imgPath); } catch {}
  }
});

test("runDelegate rejects a workspace that does not exist", async () => {
  const track = {};
  await assert.rejects(
    runDelegate({
      spec: "do it",
      mode: "agent",
      workspace: path.join(process.cwd(), "no_such_dir_12345"),
      clientFactory: promptTextFactory(track),
    }),
    (err) => err.reason === "invalid-workspace" && /does not exist/.test(err.message),
  );
  assert.equal(track.promptText, undefined, "rejected before the agent was spawned");
});

test("runDelegate rejects a workspace that is a file", async () => {
  await assert.rejects(
    runDelegate({
      spec: "do it",
      mode: "agent",
      workspace: fileURLToPath(import.meta.url),
      clientFactory: promptTextFactory({}),
    }),
    (err) => err.reason === "invalid-workspace" && /is not a directory/.test(err.message),
  );
});

test("runDelegate rejects a blank spec before spending a session", async () => {
  const track = {};
  await assert.rejects(
    runDelegate({
      spec: "   \n\t ",
      mode: "agent",
      workspace: process.cwd(),
      clientFactory: promptTextFactory(track),
    }),
    (err) => err.reason === "invalid-spec" && /empty/.test(err.message),
  );
  assert.equal(track.promptText, undefined, "rejected before the agent was spawned");
});

test("runDelegate sends a brief that names a path as written", async () => {
  const track = {};
  await runDelegate({
    spec: "fix the bug in missing/brief.md",
    mode: "agent",
    workspace: process.cwd(),
    clientFactory: promptTextFactory(track),
  });
  assert.equal(track.promptText, "fix the bug in missing/brief.md");
});

// The contract spec-as-path used to break: a brief is the prompt, whatever it looks like. This
// pins the case the old path detection got wrong — a spec that is itself an existing file name.
test("runDelegate sends a spec literally even when a file of that name exists", async () => {
  const inlineSpec = "brief.md";
  const specPath = path.join(process.cwd(), inlineSpec);
  writeFileSync(specPath, "file contents must not be used\n");
  const track = {};
  try {
    await runDelegate({
      spec: inlineSpec,
      mode: "agent",
      workspace: process.cwd(),
      clientFactory: promptTextFactory(track),
    });
    assert.equal(track.promptText, inlineSpec);
  } finally {
    try { unlinkSync(specPath); } catch {}
  }
});

function exitDuringPromptFactory() {
  return (opts) => {
    const client = fakeFactory(opts);
    client.prompt = () => new Promise(() => {
      client.emit("exit", { code: 1, signal: null, stderr: "boom-trace" });
    });
    return client;
  };
}

test("runDelegate rejects promptly when agent exits during prompt", async () => {
  const start = Date.now();
  await assert.rejects(
    () => runDelegate({
      spec: "do the thing",
      mode: "agent",
      workspace: process.cwd(),
      clientFactory: exitDuringPromptFactory(),
    }),
    (err) => {
      assert.equal(err.reason, "agent-exit");
      assert.match(err.message, /agent exited \(code=1\)/);
      assert.match(err.message, /boom-trace/);
      return true;
    }
  );
  assert.ok(Date.now() - start < 2000, "expected fail-fast rejection, not full timeout");
});

function failingPromptFactory() {
  return (opts) => {
    const client = fakeFactory(opts);
    client.prompt = async () => { throw new Error("prompt failed"); };
    return client;
  };
}

test("runDelegate leaves the ACP transcript out of the error by default", async () => {
  delete process.env.CURSOR_DELEGATE_TRANSCRIPT;
  await assert.rejects(
    () => runDelegate({
      spec: "do the thing",
      mode: "agent",
      workspace: process.cwd(),
      clientFactory: failingPromptFactory(),
    }),
    (err) => {
      assert.match(err.message, /prompt failed/);
      assert.doesNotMatch(err.message, /recent ACP transcript/);
      return true;
    }
  );
});

test("runDelegate appends the transcript when CURSOR_DELEGATE_TRANSCRIPT is set", async () => {
  process.env.CURSOR_DELEGATE_TRANSCRIPT = "12";
  try {
    await assert.rejects(
      () => runDelegate({
        spec: "do the thing",
        mode: "agent",
        workspace: process.cwd(),
        clientFactory: failingPromptFactory(),
      }),
      (err) => {
        assert.match(err.message, /prompt failed/);
        assert.match(err.message, /--- recent ACP transcript \(last 12 frames\) ---/);
        assert.match(err.message, / out /);
        assert.match(err.message, / in /);
        return true;
      }
    );
  } finally {
    delete process.env.CURSOR_DELEGATE_TRANSCRIPT;
  }
});

// The same variable is read twice — recording in jsonrpc.js, attachment here. A non-numeric
// value must read as on at the default depth in both places, not on in one and off in the other.
test("runDelegate appends the transcript when CURSOR_DELEGATE_TRANSCRIPT is a non-numeric string", async () => {
  process.env.CURSOR_DELEGATE_TRANSCRIPT = "true";
  try {
    await assert.rejects(
      () => runDelegate({
        spec: "do the thing",
        mode: "agent",
        workspace: process.cwd(),
        clientFactory: failingPromptFactory(),
      }),
      (err) => {
        assert.match(err.message, /--- recent ACP transcript \(last 50 frames\) ---/);
        return true;
      }
    );
  } finally {
    delete process.env.CURSOR_DELEGATE_TRANSCRIPT;
  }
});

function scriptedFactory({ planEntries, stopReason = "end_turn", message = "plan ready" }) {
  return () => {
    const client = stubClient("sess-scripted");
    client.prompt = async () => {
      if (planEntries) client.emit("update", { update: { sessionUpdate: "plan", entries: planEntries } });
      client.emit("update", { update: { sessionUpdate: "agent_message_chunk", content: { text: message } } });
      return { stopReason };
    };
    return client;
  };
}

test("runDelegate drops a todo without text and the values ACP does not allow", async () => {
  const out = await runDelegate({
    spec: "plan it",
    mode: "agent",
    workspace: process.cwd(),
    clientFactory: scriptedFactory({
      planEntries: [
        { content: "valid step", priority: "high", status: "pending", id: "1" },
        { content: { text: "object content violates ACP" } },
        { content: "loose fields", priority: "urgent", status: "cancelled" },
      ],
    }),
  });
  assert.deepEqual(out.todos, [
    { content: "valid step", priority: "high", status: "pending" },
    { content: "loose fields" },
  ]);
  assert.deepEqual(out.todoProgress, { total: 2, completed: 0, inProgress: 0, pending: 1 });
  assert.equal(out.protocolWarnings, undefined);
});

test("runDelegate surfaces a stop reason that is not end_turn", async () => {
  const out = await runDelegate({
    spec: "do the thing",
    mode: "agent",
    workspace: process.cwd(),
    clientFactory: scriptedFactory({ stopReason: "refusal", message: "no" }),
  });
  assert.equal(out.stopReason, "refusal");
});

test("runDelegate drops a non-string stopReason with a protocol warning", async () => {
  const out = await runDelegate({
    spec: "do the thing",
    mode: "agent",
    workspace: process.cwd(),
    clientFactory: scriptedFactory({ stopReason: { code: 7 }, message: "done" }),
  });
  assert.equal(out.stopReason, undefined);
  assert.equal(out.result, "done");
  assert.deepEqual(out.protocolWarnings, ["stopReason dropped: ACP requires a string stop reason"]);
});

// Also covers a well-formed entry passing the sanitizer whole.
test("runDelegate omits protocolWarnings when frames are well-formed", async () => {
  const out = await runDelegate({
    spec: "do it",
    mode: "agent",
    workspace: process.cwd(),
    clientFactory: scriptedFactory({ planEntries: [{ content: "ok", priority: "low", status: "in_progress" }] }),
  });
  assert.equal(out.protocolWarnings, undefined);
  assert.deepEqual(out.todos, [{ content: "ok", priority: "low", status: "in_progress" }]);
});

function abortablePromptFactory({ onAbortReady, track }) {
  return () => {
    const client = stubClient("sess-abort");
    client.cancel = async () => {};
    client.child = { pid: null, exitCode: null, signalCode: null, kill() {} };
    client.prompt = () => new Promise((resolve) => { onAbortReady?.(resolve); });
    client.stop = () => { track.stopped = true; };
    return client;
  };
}

test("runDelegate rejects with aborted when signal fires during prompt", async () => {
  const track = {};
  const ac = new AbortController();
  let resolvePrompt;
  const run = runDelegate({
    spec: "task",
    mode: "agent",
    workspace: process.cwd(),
    signal: ac.signal,
    clientFactory: abortablePromptFactory({
      track,
      onAbortReady: (resolve) => { resolvePrompt = resolve; },
    }),
  });
  await new Promise((r) => setTimeout(r, 50));
  ac.abort();
  await assert.rejects(run, (err) => {
    assert.equal(err.reason, "aborted");
    return true;
  });
  assert.equal(track.stopped, true);
  resolvePrompt?.({ stopReason: "end_turn" });
});

// The stub has no setup gate, so its set_mode reply reaches runDelegate after the abort.
test("setup that an abort orphaned arms no heartbeat", async () => {
  const ac = new AbortController();
  let releaseMode;
  let returned = false;
  const late = [];
  const run = runDelegate({
    spec: "task", workspace: process.cwd(), signal: ac.signal, heartbeatMs: 10,
    onProgress: (m) => { if (returned) late.push(m); },
    clientFactory: () => {
      const client = stubClient("sess-orphan");
      client.setMode = () => new Promise((resolve) => { releaseMode = resolve; });
      return client;
    },
  });
  while (!releaseMode) await new Promise((r) => setTimeout(r, 5));
  ac.abort();
  await assert.rejects(run, { reason: "aborted" });
  returned = true;
  releaseMode({});
  await new Promise((r) => setTimeout(r, 80));
  assert.deepEqual(late, []);
});

test("runDelegate rejects immediately when signal is already aborted", async () => {
  const ac = new AbortController();
  ac.abort();
  let factoryCalls = 0;
  await assert.rejects(
    () => runDelegate({
      spec: "task",
      mode: "agent",
      workspace: process.cwd(),
      signal: ac.signal,
      clientFactory: () => { factoryCalls++; return new EventEmitter(); },
    }),
    (err) => {
      assert.equal(err.reason, "aborted");
      return true;
    }
  );
  assert.equal(factoryCalls, 0);
});

// Each plan update is one whole todo list.
function todoFactory(lists) {
  return () => {
    const client = stubClient("sess-todo");
    client.prompt = async () => {
      for (const entries of lists) client.emit("update", { update: { sessionUpdate: "plan", entries } });
      client.emit("update", { update: { sessionUpdate: "agent_message_chunk", content: { text: "done" } } });
      return { stopReason: "end_turn" };
    };
    return client;
  };
}

// Three steps worked in order, in the entry shape grok 2.0.6 sends: content, priority, status.
const STEPS = ["Create b1.txt containing 'b1'", "Create b2.txt containing 'b2'", "Create b3.txt containing 'b3'"];
const todoList = (...statuses) => STEPS.map((content, i) => ({ content, priority: "medium", status: statuses[i] }));
const TODO_LISTS = [
  todoList("in_progress", "pending", "pending"),
  todoList("completed", "in_progress", "pending"),
  todoList("completed", "completed", "in_progress"),
  todoList("completed", "completed", "completed"),
];

test("runDelegate reports a fully-completed todo stream as counts only", async () => {
  const out = await runDelegate({
    spec: "three steps",
    workspace: process.cwd(),
    clientFactory: todoFactory(TODO_LISTS),
  });
  // The full list on a 3/3 turn restates the counts entry by entry — counts carry it alone.
  assert.equal(out.todos, undefined);
  assert.deepEqual(out.todoProgress, { total: 3, completed: 3, inProgress: 0, pending: 0 });
  assert.equal(out.protocolWarnings, undefined);
});

test("runDelegate reports a turn that ends with todos still pending", async () => {
  const out = await runDelegate({
    spec: "three steps",
    workspace: process.cwd(),
    clientFactory: todoFactory(TODO_LISTS.slice(0, 2)),
  });
  assert.equal(out.stopReason, undefined);
  assert.deepEqual(out.todoProgress, { total: 3, completed: 1, inProgress: 1, pending: 1 });
  // Unfinished work is when the list earns its place: it names what remains.
  assert.equal(out.todos.length, 3);
  assert.deepEqual(out.todos.map((t) => t.status), ["completed", "in_progress", "pending"]);
});

test("runDelegate omits todo fields when the agent tracked none", async () => {
  const out = await runDelegate({
    spec: "one small thing",
    workspace: process.cwd(),
    clientFactory: todoFactory([]),
  });
  assert.equal(out.todos, undefined);
  assert.equal(out.todoProgress, undefined);
});

test("runDelegate takes a later plan update as the whole list", async () => {
  const out = await runDelegate({
    spec: "replan",
    workspace: process.cwd(),
    clientFactory: todoFactory([
      [{ content: "first", status: "completed" }],
      [{ content: "second", status: "pending" }],
    ]),
  });
  assert.deepEqual(out.todos, [{ content: "second", status: "pending" }]);
  assert.deepEqual(out.todoProgress, { total: 1, completed: 0, inProgress: 0, pending: 1 });
});

test("runDelegate streams todo progress as it arrives", async () => {
  const seen = [];
  await runDelegate({
    spec: "three steps",
    workspace: process.cwd(),
    clientFactory: todoFactory(TODO_LISTS),
    onProgress: (m) => seen.push(m),
  });
  const todoMessages = seen.filter((m) => m.startsWith("todo"));
  assert.deepEqual(todoMessages, [
    "todo 1/3: Create b1.txt containing 'b1'",
    "todo 2/3: Create b2.txt containing 'b2'",
    "todo 3/3: Create b3.txt containing 'b3'",
    "todos 3/3 complete",
  ]);
});

test("todo progress messages are omitted when the agent tracks none", async () => {
  const seen = [];
  await runDelegate({
    spec: "one small thing",
    workspace: process.cwd(),
    clientFactory: todoFactory([]),
    onProgress: (m) => seen.push(m),
  });
  assert.equal(seen.filter((m) => m.startsWith("todo")).length, 0);
});

test("heartbeat names the in-progress todo during a silent turn", async () => {
  const lines = [];
  const factory = () => {
    const client = stubClient("sess-hb");
    client.prompt = () => {
      client.emit("update", { update: { sessionUpdate: "plan", entries: [
        { content: "Set up fixtures", status: "completed" },
        { content: "Run integration tests", status: "in_progress" },
      ] } });
      return new Promise(() => {});
    };
    return client;
  };
  await assert.rejects(
    () => runDelegate({
      spec: "hang",
      workspace: process.cwd(),
      clientFactory: factory,
      handshakeMs: 10000,
      hardCapMs: 700,
      heartbeatMs: 100,
      onProgress: (m) => lines.push(m),
    }),
    (err) => err.reason === "hard-cap"
  );
  const beats = lines.filter((l) => l.startsWith("still working"));
  assert.ok(beats.length >= 2, `expected repeated heartbeats, got ${JSON.stringify(beats)}`);
  assert.match(beats[0], /todo 2\/2: Run integration tests/);
});

function hangingFactory({ todos: lists = [], emit, title, loadFails } = {}) {
  return () => {
    const client = stubClient("sess-forensics");
    client.loadSession = async () => {
      if (loadFails) throw rpcError(-32602, "Invalid params: Session stale-id not found");
    };
    client.cancel = async () => {};
    client.prompt = () => {
      if (title) client.emit("update", { update: { sessionUpdate: "session_info_update", title } });
      for (const entries of lists) client.emit("update", { update: { sessionUpdate: "plan", entries } });
      emit?.(client);
      return new Promise(() => {});
    };
    return client;
  };
}

test("hard-cap error in plan mode leaves the plan's steps out of its todo count", async () => {
  await assert.rejects(
    () => runDelegate({
      spec: "hang", mode: "plan", workspace: process.cwd(),
      clientFactory: hangingFactory({ todos: TODO_LISTS.slice(0, 2) }),
      handshakeMs: 10000, hardCapMs: 300, heartbeatMs: 0,
    }),
    (err) => {
      assert.equal(err.reason, "hard-cap");
      assert.doesNotMatch(err.message, /todos completed/);
      return true;
    }
  );
});

test("hard-cap error reports todo progress, files touched and the resume id", async () => {
  await assert.rejects(
    () => runDelegate({
      spec: "hang",
      workspace: process.cwd(),
      clientFactory: hangingFactory({
        todos: TODO_LISTS.slice(0, 2),
        emit: (client) => client.emit("update", { update: {
          sessionUpdate: "tool_call_update", toolCallId: "t1", status: "in_progress",
          content: [{ type: "diff", path: "b1.txt" }],
        } }),
      }),
      handshakeMs: 10000,
      hardCapMs: 300,
      heartbeatMs: 0,
    }),
    (err) => {
      assert.equal(err.reason, "hard-cap");
      assert.match(err.message, /1 of 3 todos completed/);
      assert.match(err.message, /todo 2\/3: Create b2\.txt/);
      assert.match(err.message, /Files reported edited: b1\.txt/);
      assert.match(err.message, /Resume with resumeSessionId sess-forensics/);
      assert.match(err.message, /raise CURSOR_DELEGATE_HARD_CAP_MS/);
      return true;
    }
  );
});

test("timeout error names the turn and a resume that had already failed", async () => {
  await assert.rejects(
    () => runDelegate({
      spec: "hang",
      resumeSessionId: "stale-id",
      workspace: process.cwd(),
      clientFactory: hangingFactory({ title: "Auth Refactor", loadFails: true }),
      handshakeMs: 10000,
      hardCapMs: 300,
      heartbeatMs: 0,
    }),
    (err) => {
      assert.match(err.message, /titled this turn "Auth Refactor"/);
      assert.match(err.message, /resuming stale-id had already failed \(.*Session stale-id not found\)/);
      assert.match(err.message, /none of that earlier work was in context/);
      assert.match(err.message, /Resume with resumeSessionId sess-forensics/);
      return true;
    }
  );
});

test("timeout error stays quiet about resume and title when neither applies", async () => {
  await assert.rejects(
    () => runDelegate({
      spec: "hang",
      workspace: process.cwd(),
      clientFactory: hangingFactory(),
      handshakeMs: 10000,
      hardCapMs: 300,
      heartbeatMs: 0,
    }),
    (err) => {
      assert.doesNotMatch(err.message, /titled this turn/);
      assert.doesNotMatch(err.message, /had already failed/);
      return true;
    }
  );
});

test("an aborted error names its resume id without the stall forensics", async () => {
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 150);
  await assert.rejects(
    () => runDelegate({
      spec: "hang",
      workspace: process.cwd(),
      clientFactory: hangingFactory({ todos: TODO_LISTS.slice(0, 1) }),
      handshakeMs: 10000,
      hardCapMs: 10000,
      heartbeatMs: 0,
      signal: controller.signal,
    }),
    (err) => {
      assert.equal(err.reason, "aborted");
      assert.equal(err.message, "delegation aborted by MCP host. Resume with resumeSessionId sess-forensics.");
      return true;
    }
  );
});

test("timeout forensics stay quiet when the agent tracked no todos", async () => {
  await assert.rejects(
    () => runDelegate({
      spec: "hang",
      workspace: process.cwd(),
      clientFactory: hangingFactory(),
      handshakeMs: 10000,
      hardCapMs: 300,
      heartbeatMs: 0,
    }),
    (err) => {
      assert.doesNotMatch(err.message, /todos completed/);
      assert.doesNotMatch(err.message, /Files reported edited/);
      assert.match(err.message, /does not stream shell output/);
      return true;
    }
  );
});

function modelListFactory(availableModels) {
  return () => {
    const client = stubClient("sess-models");
    client.newSession = async () => {
      if (availableModels !== undefined) client.sessionModels = { availableModels };
      return { sessionId: "sess-models" };
    };
    client.prompt = async () => {
      client.emit("update", { update: { sessionUpdate: "agent_message_chunk", content: { text: "ok" } } });
      return { stopReason: "end_turn" };
    };
    return client;
  };
}

test("runDelegate rejects an unknown model and names the agent's real list", async () => {
  await assert.rejects(
    () => runDelegate({
      spec: "go",
      workspace: process.cwd(),
      model: "gpt-9-imaginary",
      clientFactory: modelListFactory([{ modelId: "composer-2.5" }, { modelId: "claude-opus-4-8" }]),
    }),
    (err) => {
      assert.equal(err.reason, "unknown-model");
      assert.match(err.message, /Unknown model "gpt-9-imaginary"/);
      assert.match(err.message, /composer-2\.5, claude-opus-4-8/);
      return true;
    }
  );
});

test("runDelegate accepts a model the agent advertises", async () => {
  const out = await runDelegate({
    spec: "go",
    workspace: process.cwd(),
    model: "claude-opus-4-8",
    clientFactory: modelListFactory([{ modelId: "composer-2.5" }, { modelId: "claude-opus-4-8" }]),
  });
  assert.equal(out.result, "ok");
});

test("runDelegate skips model validation when the agent advertises no list", async () => {
  const out = await runDelegate({
    spec: "go",
    workspace: process.cwd(),
    model: "anything-goes",
    clientFactory: modelListFactory(undefined),
  });
  assert.equal(out.result, "ok");
});

test("onPromptSent fires once with the session id, after the session opens and before the turn ends", async () => {
  const events = [];
  await runDelegate({
    spec: "do the thing",
    workspace: process.cwd(),
    clientFactory: fakeFactory,
    onSessionReady: (id) => events.push(`session ${id}`),
    onPromptSent: (id) => events.push(`prompt ${id}`),
    onTurnEnd: () => events.push("turn end"),
  });
  events.push("settled");
  assert.deepEqual(events, ["session sess-1", "prompt sess-1", "turn end", "settled"]);
});

test("onPromptSent carries why a resumed id ran as a fresh session, and nothing for one that did not", async () => {
  const notes = [];
  const run = (resumeSessionId) => runDelegate({
    spec: "do the thing", workspace: process.cwd(), resumeSessionId, clientFactory: fakeFactory,
    onPromptSent: (_id, note) => notes.push(note),
  });
  await run("unknown");
  await run(undefined);
  assert.match(notes[0], /^resuming unknown had already failed \(.+\), so this ran as a fresh session and none of that earlier work was in context\.$/);
  assert.equal(notes[1], undefined);
});

test("a stop that could not confirm the agent exited is a protocol warning on the result", async () => {
  const out = await runDelegate({
    spec: "task", workspace: process.cwd(),
    clientFactory: () => { const client = stubClient("sess-x"); client.stop = async () => false; return client; },
  });
  assert.ok(out.protocolWarnings.some((w) => /could not confirm that cursor-agent and its processes exited/.test(w)), String(out.protocolWarnings));
});

test("onPromptSent does not fire for a delegation whose model is rejected", async () => {
  let sent = 0;
  await assert.rejects(() => runDelegate({
    spec: "go",
    workspace: process.cwd(),
    model: "gpt-9-imaginary",
    clientFactory: modelListFactory([{ modelId: "composer-2.5" }]),
    onPromptSent: () => { sent++; },
  }), (err) => err.reason === "unknown-model");
  assert.equal(sent, 0);
});

// An edit tool_call carries title "Edit File" and no locations, so the file it touched is only
// knowable from the diff frame that follows — which still feeds filesReportedByEditTools, in any
// mode. (The mode is not an enforced boundary; the diff is the source of truth, so it is reported
// the same whether the agent was asked to plan or to implement.)
test("runDelegate reports a plan-mode edit via filesReportedByEditTools from its diff frame", async () => {
  const out = await runDelegate({
    spec: "plan it",
    mode: "plan",
    workspace: process.cwd(),
    clientFactory: replayFactory([
      { sessionUpdate: "tool_call", toolCallId: "e1", kind: "edit", title: "Edit File", status: "pending" },
      { sessionUpdate: "tool_call_update", toolCallId: "e1", status: "completed",
        content: [{ type: "diff", path: path.join(process.cwd(), "docs", "plan.md") }] },
      msgChunk("Saved the plan."),
    ]),
  });
  assert.deepEqual(out.filesReportedByEditTools, ["docs/plan.md"]);
});

// session/load replays the previous turn: measured 23 frames, incl. tool_call with
// synthetic "replay-0-N" ids and tool_call_update carrying real diff blocks.
function loadReplayFactory() {
  const client = stubClient("sess-new");
  const replay = () => {
    client.emit("update", { update: { sessionUpdate: "user_message_chunk", content: { text: "earlier request" } } });
    client.emit("update", { update: { sessionUpdate: "tool_call", toolCallId: "replay-0-2", title: "Edit File", status: "pending" } });
    client.emit("update", { update: { sessionUpdate: "tool_call_update", toolCallId: "replay-0-2", status: "completed",
      content: [{ type: "diff", path: "from-a-previous-turn.txt" }] } });
    client.emit("update", { update: { sessionUpdate: "agent_message_chunk", content: { text: "stale result text" } } });
  };
  client.loadSession = async () => { replay(); return {}; };
  client.prompt = async () => {
    client.emit("update", { update: { sessionUpdate: "agent_message_chunk", content: { text: "fresh answer" } } });
    return { stopReason: "end_turn" };
  };
  return () => client;
}

test("replayed session/load frames do not leak into the result or touched files", async () => {
  const progress = [];
  const out = await runDelegate({
    spec: "continue",
    workspace: process.cwd(),
    resumeSessionId: "sess-old",
    clientFactory: loadReplayFactory(),
    onProgress: (m) => progress.push(m),
  });
  // The reset before the prompt cannot unsend a notification, so replayed frames must
  // never reach onProgress in the first place.
  assert.deepEqual(progress.filter((m) => /Edit File|from-a-previous-turn/.test(m)), []);
  assert.equal(out.result, "fresh answer");
  assert.equal(out.resultSource, undefined);
  assert.equal(out.filesReportedByEditTools, undefined, "replayed diff frames must not surface as this turn's edits");
  assert.equal(out.resumed, true);
});

// The same rule as above, over the real fake-acp subprocess rather than a hand stub: the replay
// arrives through an actual ACP transport, so this also covers the client's own framing.
test("a diff replayed during session/load stays out of the resumed turn's reported files", async () => {
  const replayTouchedFactory = () => (opts) => {
    const client = fakeFactory(opts);
    const origLoad = client.loadSession.bind(client);
    client.loadSession = async (sessionId, cwd) => {
      const res = await origLoad(sessionId, cwd);
      client.emit("update", {
        update: {
          sessionUpdate: "tool_call_update",
          content: [{ type: "diff", path: "stale-replay.txt" }],
        },
      });
      return res;
    };
    return client;
  };
  const out = await runDelegate({
    spec: "continue",
    mode: "agent",
    resumeSessionId: "sess-resumed",
    workspace: process.cwd(),
    clientFactory: replayTouchedFactory(),
  });
  assert.equal(out.resumed, true);
  assert.deepEqual(out.filesReportedByEditTools, ["hello.txt"]);
  assert.ok(!out.filesReportedByEditTools.includes("stale-replay.txt"));
});

test("a non-positive hard cap falls back to the default instead of firing instantly", async () => {
  // Number("") is 0, so a blank env var would arm a zero-length deadline that fails every call.
  const prev = process.env.CURSOR_DELEGATE_HARD_CAP_MS;
  process.env.CURSOR_DELEGATE_HARD_CAP_MS = "0";
  try {
    const out = await runDelegate({ workspace: process.cwd(), spec: "hi", clientFactory: thinkingFactory(), heartbeatMs: 0 });
    assert.equal(out.result, "done");
  } finally {
    if (prev === undefined) delete process.env.CURSOR_DELEGATE_HARD_CAP_MS;
    else process.env.CURSOR_DELEGATE_HARD_CAP_MS = prev;
  }
});

test("frames arriving after the prompt settles do not mutate the finished turn", async () => {
  // A late tool_call_update carrying a diff used to be folded into the result while it was
  // still being assembled across awaits.
  let emitLate;
  const clientFactory = () => {
    const client = stubClient("sess-late");
    client.prompt = async () => {
      client.emit("update", { update: { sessionUpdate: "agent_message_chunk", content: { text: "answer" } } });
      emitLate = () => client.emit("update", {
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "late",
          status: "completed",
          content: [{ type: "diff", path: "ghost.js" }],
        },
      });
      return { stopReason: "end_turn" };
    };
    return client;
  };
  const out = await runDelegate({
    spec: "task",
    workspace: process.cwd(),
    clientFactory,
    heartbeatMs: 0,
    onProgress: () => emitLate?.(),
  });
  assert.equal(out.result, "answer");
  assert.equal(out.filesReportedByEditTools, undefined, "a frame after the turn belongs to no turn");
});

test("a delegation without a workspace is refused before anything is spawned", async () => {
  // The server's own cwd under npx or a plugin launch is a cache directory or the user's home,
  // so a defaulted workspace put an auto-approved agent to work on a tree nobody asked about
  // while every layer reported success.
  let spawned = false;
  const clientFactory = () => { spawned = true; return {}; };
  for (const workspace of [undefined, "", "   "]) {
    await assert.rejects(
      () => runDelegate({ spec: "task", workspace, clientFactory }),
      (err) => err.reason === "invalid-workspace" && /workspace is required/.test(err.message)
    );
  }
  assert.equal(spawned, false, "the workspace check must run before the agent is spawned");
});

test("a cancel that arrives before the prompt is sent stops the prompt from going out", async () => {
  let client;
  const prev = process.env.CURSOR_DELEGATE_TRANSCRIPT;
  process.env.CURSOR_DELEGATE_TRANSCRIPT = "50";
  let out;
  let promptSent = false;
  try {
    out = await runDelegate({
      spec: "do the thing", workspace: process.cwd(),
      clientFactory: (opts) => (client = fakeFactory(opts)),
      onSessionReady: (sid) => { client.cancel(sid); },
      onPromptSent: () => { promptSent = true; },
    });
  } finally {
    if (prev === undefined) delete process.env.CURSOR_DELEGATE_TRANSCRIPT;
    else process.env.CURSOR_DELEGATE_TRANSCRIPT = prev;
  }
  const sent = client.peer.getLog().filter((e) => e.dir === "out").map((e) => JSON.parse(e.line).method);
  assert.ok(sent.includes("session/cancel"), JSON.stringify(sent));
  assert.ok(!sent.includes("session/prompt"), `no prompt may follow the cancel: ${JSON.stringify(sent)}`);
  assert.equal(promptSent, false);
  assert.equal(out.stopReason, "cancelled");
  assert.equal(out.result, "");
  assert.equal(out.filesReportedByEditTools, undefined);
  assert.ok(!(out.protocolWarnings ?? []).some((w) => /without emitting any message/.test(w)), JSON.stringify(out.protocolWarnings));
});

// The agent never answers set_config_option, so only the cancel can end setup.
test("a cancel before the prompt ends the delegation without waiting on the setup call in flight", async () => {
  let client;
  const started = Date.now();
  const out = await runDelegate({
    spec: "task", workspace: process.cwd(), handshakeMs: 10000,
    clientFactory: (opts) => (client = new AcpClient({
      ...opts,
      spawnSpec: { command: process.execPath, args: [fileURLToPath(new URL("./fixtures/session-then-hang-stub.js", import.meta.url))], options: { shell: false } },
    })),
    onSessionReady: (sid) => { setTimeout(() => client.cancel(sid), 200); },
  });
  assert.equal(out.stopReason, "cancelled");
  assert.equal(out.result, "");
  assert.ok(Date.now() - started < 5000, `the delegation returned ${Date.now() - started} ms in`);
});

// The stub sends a frame as runDelegate reads the image attachment, before the prompt goes out.
test("a frame the agent sends while attachments are read stays out of the result", async () => {
  const image = path.join(tmpdir(), `cdm-chatter-${process.pid}-${Date.now()}.png`);
  writeFileSync(image, Buffer.alloc(64));
  try {
    const out = await runDelegate({
      spec: "task", workspace: process.cwd(), contextFiles: [image],
      clientFactory: () => {
        const client = stubClient("sess-chatter");
        Object.defineProperty(client, "agentCapabilities", {
          get: () => {
            client.emit("update", { update: msgChunk("setup chatter") });
            return { promptCapabilities: { image: true } };
          },
        });
        client.prompt = async () => {
          client.emit("update", { update: msgChunk("done") });
          return { stopReason: "end_turn" };
        };
        return client;
      },
    });
    assert.equal(out.result, "done");
  } finally {
    unlinkSync(image);
  }
});

test("the delegation returns only once the agent has exited", async () => {
  let client;
  let stops = 0;
  const out = await runDelegate({
    spec: "task", workspace: process.cwd(),
    clientFactory: (opts) => {
      client = fakeFactory(opts);
      const stop = client.stop.bind(client);
      client.stop = (o) => { stops++; return stop(o); };
      return client;
    },
  });
  assert.equal(out.result, "done");
  assert.equal(isChildAlive(client.child), false);
  assert.equal(stops, 1, "a seen exit needs no second stop");
});

test("an agent the stop could not confirm exited is reported", async () => {
  let stops = 0;
  let stopsAtTurnEnd;
  const factory = (prompt) => () => {
    const client = stubClient("sess-stuck");
    client.prompt = () => prompt(client);
    client.stop = async () => { stops++; return false; };
    client.child = { pid: 4242 };
    return client;
  };
  const out = await runDelegate({
    spec: "task", workspace: process.cwd(),
    onTurnEnd: () => { stopsAtTurnEnd = stops; },
    clientFactory: factory(async (client) => {
      client.emit("update", { update: msgChunk("ok") });
      return { stopReason: "end_turn" };
    }),
  });
  assert.equal(stopsAtTurnEnd, 0, "the turn ends before its agent is stopped");
  assert.equal(stops, 1, "the agent is stopped once");
  assert.ok(out.protocolWarnings?.some((w) => /\(pid 4242\) but could not confirm that cursor-agent and its processes exited/.test(w)), JSON.stringify(out.protocolWarnings));
  await assert.rejects(runDelegate({
    spec: "task", workspace: process.cwd(),
    clientFactory: factory(async () => { throw Object.assign(new Error("boom"), { code: -32603 }); }),
  }), /could not confirm that cursor-agent and its processes exited/);
});

// One case per note: the exit note (thrown before the session, the stop sees no exit), the resume
// hint (thrown once the session is open), and the reason a JSON-RPC code gives.
test("every note the bridge adds reaches the caller, whatever the agent's side threw", async () => {
  const cases = [
    { at: "start", thrown: Object.freeze(Object.assign(new Error("boom"), { reason: "spawn-failed" })), exited: false, reason: "spawn-failed", notes: ["boom", "could not confirm that cursor-agent and its processes exited"] },
    { at: "prompt", thrown: Object.freeze(new Error("boom")), notes: ["boom", "Resume with resumeSessionId sess-frozen"] },
    { at: "prompt", thrown: "a bare string", notes: ["a bare string", "Resume with resumeSessionId sess-frozen"] },
    { at: "setMode", thrown: Object.freeze(Object.assign(new Error("Invalid params"), { code: -32602 })), reason: "agent-error", code: -32602, notes: ["Invalid params", "Resume with resumeSessionId sess-frozen"] },
    { at: "setMode", thrown: Object.assign(new Error("Internal error"), { code: -32603, reason: "" }), reason: "agent-error", code: -32603, notes: ["Internal error"] },
  ];
  for (const { at, thrown, exited = true, reason, code, notes } of cases) {
    await assert.rejects(
      () => runDelegate({
        spec: "task", workspace: process.cwd(),
        clientFactory: () => {
          const client = stubClient("sess-frozen");
          client[at] = async () => { throw thrown; };
          client.stop = async () => exited;
          return client;
        },
      }),
      (err) => {
        assert.equal(err.reason, reason, `${at}: ${err?.message}`);
        assert.equal(err.code, code);
        assert.equal(err.cause, thrown);
        for (const note of notes) assert.ok(err.message.includes(note), `${at}: "${note}" missing from: ${err.message}`);
        return true;
      }
    );
  }
});

// A stub agent that makes one request of the bridge mid-turn, through the handler runDelegate hands it.
function askingFactory(handler, payload, message = "done") {
  return (opts) => {
    const client = stubClient("sess-asks");
    client.prompt = async () => {
      opts[handler](payload);
      client.emit("update", { update: { sessionUpdate: "agent_message_chunk", content: { text: message } } });
      return { stopReason: "end_turn" };
    };
    return client;
  };
}

test("runDelegate reports each question with text, and the option labels that are strings", async () => {
  const out = await runDelegate({
    spec: "task", workspace: process.cwd(),
    clientFactory: askingFactory("onQuestions", [
      { id: "q1", question: "TOML or JSON?", options: [{ id: "a", label: "TOML", description: "" }, { id: "b", label: 7 }, null, { id: "c", label: "JSON", description: "what the CLI reads today" }] },
      { id: "q2", question: "Which branch?", multiSelect: true },
      { id: "q3", question: "   " },
      { id: "q4", question: { text: "not a string" } },
      null,
    ]),
  });
  assert.deepEqual(out.questions, [
    { question: "TOML or JSON?", options: ["TOML", "JSON — what the CLI reads today"] },
    { question: "Which branch?", options: [], multiSelect: true },
  ]);
  assert.equal(out.protocolWarnings, undefined);
});

test("runDelegate omits questions when the request carries no question list", async () => {
  for (const questions of [undefined, "which?", []]) {
    const out = await runDelegate({ spec: "task", workspace: process.cwd(), clientFactory: askingFactory("onQuestions", questions) });
    assert.equal(out.questions, undefined);
  }
});

test("runDelegate keeps the agent's message as the result when the plan handed over is blank or not text", async () => {
  for (const planContent of [undefined, "  \n", { plan: "# Plan" }]) {
    const out = await runDelegate({
      spec: "task", mode: "plan", workspace: process.cwd(),
      clientFactory: askingFactory("onPlanHandoff", planContent, "plan ready"),
    });
    assert.equal(out.result, "plan ready");
  }
});

// A loaded session reports the folder it opened in; sessionCwd is where AcpClient keeps it.
function resumedInFactory(sessionCwd, onPrompt) {
  return () => {
    const client = stubClient("sess-elsewhere");
    client.loadSession = async () => { client.sessionCwd = sessionCwd; };
    client.prompt = async () => {
      onPrompt?.();
      return { stopReason: "end_turn" };
    };
    return client;
  };
}

test("runDelegate refuses a resume the agent opened in a folder that is not the workspace", async () => {
  const other = tmpdir();
  let prompts = 0;
  await assert.rejects(
    () => runDelegate({
      spec: "task", resumeSessionId: "sess-elsewhere", workspace: process.cwd(),
      clientFactory: resumedInFactory(other, () => { prompts++; }),
    }),
    (err) => {
      assert.equal(err.reason, "resume-workspace-mismatch");
      assert.ok(err.message.includes(`session sess-elsewhere belongs to ${other} and opens there, not in ${process.cwd()}.`), err.message);
      assert.ok(err.message.includes(`Resume it with workspace ${other}, or omit resumeSessionId to start fresh in ${process.cwd()}.`), err.message);
      return true;
    }
  );
  assert.equal(prompts, 0);
});

test("runDelegate resumes when the agent reports no folder, or the workspace under another spelling", async () => {
  for (const sessionCwd of [undefined, "", 7, process.cwd() + path.sep]) {
    const out = await runDelegate({
      spec: "task", resumeSessionId: "sess-elsewhere", workspace: process.cwd(),
      clientFactory: resumedInFactory(sessionCwd),
    });
    assert.equal(out.resumed, true);
  }
});

test("runDelegate turns the agent's subagents off in plan and ask, and leaves them on in agent mode", async () => {
  const envOf = async (mode) => {
    let env;
    await runDelegate({
      spec: "task", mode, workspace: process.cwd(),
      clientFactory: (opts) => { env = opts.agentEnv; return stubClient("sess-env"); },
    });
    return env;
  };
  assert.deepEqual(await envOf("plan"), { GROK_SUBAGENTS: "0" });
  assert.deepEqual(await envOf("ask"), { GROK_SUBAGENTS: "0" });
  assert.equal(await envOf("agent"), undefined);
});
