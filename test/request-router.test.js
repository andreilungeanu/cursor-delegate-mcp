import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequestRouter } from "../src/request-router.js";

function harness({ onPlanHandoff, onQuestions } = {}) {
  const responses = [];
  const router = createRequestRouter({
    respond: (id, result) => responses.push({ id, result }),
    respondError: (id, code, message) => responses.push({ id, error: { code, message } }),
    onPlanHandoff,
    onQuestions,
  });
  return { router, responses };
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

// Selecting opts[0] there would return a reject id as a `selected` outcome.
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
  const { router, responses } = harness({ onPlanHandoff: (content) => seen.push(content) });
  await router(0, "_x.ai/exit_plan_mode", { sessionId: "s", toolCallId: "t", planContent: "# Plan" });
  assert.deepEqual(seen, ["# Plan"]);
  assert.equal(responses.length, 1);
  assert.equal(responses[0].id, 0);
  assert.equal(responses[0].error.code, -32601);
});

test("ask_user_question hands the questions to onQuestions and is answered as the user wanting to discuss them", async () => {
  const seen = [];
  const questions = [{ id: "q1", question: "Which?", options: [{ id: "a", label: "A" }] }];
  const { router, responses } = harness({ onQuestions: (q) => seen.push(q) });
  await router(1, "_x.ai/ask_user_question", { sessionId: "s", toolCallId: "t", questions, mode: "plan" });
  assert.deepEqual(seen, [questions]);
  assert.equal(responses.length, 1);
  assert.deepEqual(responses[0].result, { outcome: "chat_about_this", partial_answers: {} });
});

test("unknown method fails safe with an error, never hangs", async () => {
  const { router, responses } = harness();
  await router(8, "_x.ai/some_future_method", { weird: true });
  assert.equal(responses[0].id, 8);
  assert.equal(responses[0].error.code, -32601);
});

// ACP assigns -32000 to auth_required, which would send the agent to log in over a bridge bug.
test("catch path: a thrown handler error returns -32603, not ACP's -32000 auth_required", async () => {
  const { router, responses } = harness({ onPlanHandoff: () => { throw new Error("boom"); } });
  await router(13, "_x.ai/exit_plan_mode", { planContent: "# Plan" });
  assert.equal(responses[0].error.code, -32603);
});
