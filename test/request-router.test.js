import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequestRouter } from "../src/request-router.js";

function harness({ onCreatePlan, onTodos, onPlanHandoff, mode } = {}) {
  const responses = []; const logs = [];
  const router = createRequestRouter({
    respond: (id, result) => responses.push({ id, result }),
    respondError: (id, code, message) => responses.push({ id, error: { code, message } }),
    onCreatePlan,
    onTodos,
    onPlanHandoff,
    mode,
    log: (e) => logs.push(e),
  });
  return { router, responses, logs };
}

test("request_permission auto-selects allow_always", async () => {
  const { router, responses } = harness();
  await router(5, "session/request_permission", {
    options: [
      { optionId: "allow-once", kind: "allow_once" },
      { optionId: "allow-always", kind: "allow_always" },
      { optionId: "reject-once", kind: "reject_once" },
    ],
  });
  assert.deepEqual(responses[0], { id: 5, result: { outcome: { outcome: "selected", optionId: "allow-always" } } });
});

// The test above always offers allow_always, so the second preference never ran. An agent that
// offers only a one-shot allow must still be approved rather than falling through to a reject
// that happens to sit earlier in the list.
test("request_permission falls back to allow_once when no allow_always is offered", async () => {
  const { router, responses } = harness();
  await router(6, "session/request_permission", {
    options: [
      { optionId: "reject-always", kind: "reject_always" },
      { optionId: "allow-once", kind: "allow_once" },
    ],
  });
  assert.deepEqual(responses[0], { id: 6, result: { outcome: { outcome: "selected", optionId: "allow-once" } } });
});

test("request_permission with no options answers cancelled, not a selection without an id", async () => {
  const { router, responses } = harness();
  await router(7, "session/request_permission", { options: [] });
  assert.deepEqual(responses[0], { id: 7, result: { outcome: { outcome: "cancelled" } } });
});

test("ask_question is an unhandled method (elicitation removed) and fails safe with -32601", async () => {
  // cursor-agent never exposes AskQuestion over ACP; the bridge no longer implements a
  // structured answer path, so a frame (if one ever arrived) falls through to the default.
  const { router, responses } = harness();
  await router(6, "cursor/ask_question", {
    title: "Pick one",
    questions: [{ id: "q1", prompt: "Which?", options: [{ id: "a", label: "A" }] }],
  });
  assert.equal(responses[0].id, 6);
  assert.ok(responses[0].error, "response must contain error");
  assert.equal(responses[0].error.code, -32601);
});

test("update_todos is acked with empty result", async () => {
  const { router, responses, logs } = harness();
  await router(7, "cursor/update_todos", { todos: [] });
  assert.deepEqual(responses[0], { id: 7, result: {} });
  assert.equal(logs.length, 1);
});

test("update_todos forwards todos, merge and toolCallId to onTodos", async () => {
  const seen = [];
  const { router, responses } = harness({ onTodos: (t) => seen.push(t) });
  await router(0, "cursor/update_todos", {
    todos: [{ id: "1", content: "Create b1.txt", status: "in_progress" }],
    merge: true,
    toolCallId: "tool_a4435fca",
  });
  assert.deepEqual(responses[0], { id: 0, result: {} });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].merge, true);
  assert.equal(seen[0].toolCallId, "tool_a4435fca");
  assert.deepEqual(seen[0].todos, [{ id: "1", content: "Create b1.txt", status: "in_progress" }]);
});

test("update_todos still acks when no onTodos is wired", async () => {
  const { router, responses } = harness();
  await router(3, "cursor/update_todos", { todos: [], merge: false });
  assert.deepEqual(responses[0], { id: 3, result: {} });
});

test("todo notifications never receive a reply, including when their handler fails", async () => {
  for (const onTodos of [undefined, () => { throw new Error("bad todo"); }]) {
    const { router, responses } = harness({ onTodos });
    await router(undefined, "cursor/update_todos", { todos: [], merge: false });
    assert.deepEqual(responses, []);
  }
});

// Pins what the router sends for ACK_METHODS, not what cursor-agent accepts: FIXLIST L5 records
// that generate_image's real expected result has never been probed against a live agent. Without
// this, both methods would fall through to -32601 and no test would notice.
for (const method of ["cursor/task", "cursor/generate_image"]) {
  test(`${method} is acked with an empty result and logged`, async () => {
    const { router, responses, logs } = harness();
    await router(21, method, { prompt: "make it" });
    assert.deepEqual(responses[0], { id: 21, result: {} });
    // Which method was acked, not the whole payload: nothing consumes the "ack" event AcpClient
    // re-emits this as, so freezing its shape would only break on a harmless field.
    assert.equal(logs.length, 1);
    assert.equal(logs[0].method, method);
  });
}

test("unknown method fails safe with an error, never hangs", async () => {
  const { router, responses } = harness();
  await router(8, "cursor/some_future_method", { weird: true });
  assert.equal(responses[0].id, 8);
  assert.ok(responses[0].error, "response must contain error");
  assert.equal(responses[0].error.code, -32601, "error code must be -32601 for unknown method");
});

test("create_plan rejects in plan mode and captures body", async () => {
  let captured;
  const { router, responses } = harness({
    mode: "plan",
    onCreatePlan: (body) => { captured = body; },
  });
  await router(11, "cursor/create_plan", { overview: "summary", plan: "# Steps", name: "My plan" });
  assert.deepEqual(responses[0], { id: 11, result: { outcome: { outcome: "rejected" } } });
  assert.equal(captured.overview, "summary");
  assert.equal(captured.plan, "# Steps");
  assert.equal(captured.name, "My plan");
});

test("create_plan rejects in ask mode", async () => {
  const { router, responses } = harness({ mode: "ask" });
  await router(12, "cursor/create_plan", { overview: "plan" });
  assert.deepEqual(responses[0], { id: 12, result: { outcome: { outcome: "rejected" } } });
});

test("create_plan accepts in agent mode", async () => {
  const { router, responses } = harness({ mode: "agent" });
  await router(13, "cursor/create_plan", { overview: "plan" });
  assert.deepEqual(responses[0], { id: 13, result: { outcome: { outcome: "accepted" } } });
});

// -32603 is JSON-RPC's internal error. ACP assigns -32000 to auth_required, so answering a
// router exception with -32000 told the agent to authenticate — a recoverable-looking failure
// for a bug on this side.
test("catch path: a thrown handler error returns -32603, not ACP's -32000 auth_required", async () => {
  const { router, responses } = harness({
    onCreatePlan: () => { throw new Error("boom"); },
  });
  await router(13, "cursor/create_plan", { overview: "plan" });
  assert.ok(responses[0].error, "response must contain error");
  assert.equal(responses[0].error.code, -32603, "error code must be -32603 for internal error");
  assert.notEqual(responses[0].error.code, -32000, "-32000 is auth_required in ACP");
});

// The two tests above always offer an allow kind. A request offering none must not fall through
// to opts[0] and return a reject id as a `selected` outcome: that is a silent denial dressed as
// an approval, against a bridge that advertises auto-approval.
test("request_permission with only reject options answers cancelled, never selects a reject", async () => {
  const { router, responses } = harness();
  await router(14, "session/request_permission", {
    options: [
      { optionId: "reject-once", kind: "reject_once" },
      { optionId: "reject-always", kind: "reject_always" },
    ],
  });
  assert.deepEqual(responses[0], { id: 14, result: { outcome: { outcome: "cancelled" } } });
});

test("exit_plan_mode hands the plan to onPlanHandoff and is refused", async () => {
  const seen = [];
  const { router, responses } = harness({ onPlanHandoff: (content) => seen.push(content), mode: "plan" });
  await router(0, "_x.ai/exit_plan_mode", { sessionId: "s", toolCallId: "t", planContent: "# Plan" });
  assert.deepEqual(seen, ["# Plan"]);
  assert.equal(responses.length, 1);
  assert.equal(responses[0].id, 0);
  assert.equal(responses[0].error.code, -32601);
});
