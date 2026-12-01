// The turn in progress, in one object so it can be wiped as one: session/load replays the
// previous turn as ordinary updates. Declare every field in freshFields(), which reset() applies;
// a field kept elsewhere leaks stale data into a resumed turn.

const isTerminalToolStatus = (status) =>
  status === "completed" || status === "failed" || status === "cancelled";

// Each stream reports its newest complete sentence, at most one per throttle window.
// Capital-letter boundary: cursor-agent thoughts arrive as sentences with no separator.
const SENTENCE_END = /[.!?](?=\s|[A-Z])|\n/;
const MARKDOWN_LINE = /^(?:[|#>`~*_=+-]|\d+[.)]\s)/;
/**
 * @param {string} prefix
 * @param {((message: string) => void) | undefined} onProgress
 * @param {number} throttleMs
 */
function progressStream(prefix, onProgress, throttleMs) {
  let buf = "", pending = null, lastEmit = 0;
  const flush = (force) => {
    if (pending === null || (!force && Date.now() - lastEmit < throttleMs)) return;
    lastEmit = Date.now();
    try { onProgress?.(prefix + pending); } catch {}
    pending = null;
  };
  const take = (s) => {
    const line = s.replace(/\s+/g, " ").trim().slice(0, 200);
    if (line.length > 3 && !MARKDOWN_LINE.test(line)) pending = line;
    flush(false);
  };
  return {
    push(text) {
      buf += text;
      for (let m; (m = SENTENCE_END.exec(buf)); buf = buf.slice(m.index + 1)) {
        take(buf.slice(0, m.index + 1));
      }
      if (buf.length > 300) { take(buf); buf = ""; }
    },
    end() { take(buf); buf = ""; flush(true); },
    reset() { buf = ""; pending = null; },
  };
}

function freshFields() {
  return {
    resultChunks: [],
    // Text a later tool call superseded: usually a preamble, but the whole answer when the agent
    // replied and then ran one more command. Handed back, labelled, only when nothing followed.
    discardedResult: "",
    sawToolCall: false,
    collectingPostToolResult: false,
    activeToolCalls: new Set(),
    // Ids seen terminal, so a stale non-terminal re-send is dropped instead of restarting
    // collection and demoting the collected final message.
    finishedToolCalls: new Set(),
    // The agent's todo list: each plan update carries the whole list.
    planEntries: [],
    // The plan Grok Build sends with its request to leave plan mode, in place of prose.
    planHandoff: undefined,
    // What the agent asked through its question tool, which the bridge cannot answer.
    questions: [],
    // What the agent said before its first question. What follows answers the bridge's reply, which
    // reads to the agent as a wish to clarify ("What would you like to clarify?", measured).
    questionLeadIn: undefined,
    // The text each tool call cut off, by call id: the question tool's is the lead-in to the question.
    textBeforeTool: new Map(),
    // Grok Build's background tasks that have not reported completing, by id, as their command.
    backgroundTasks: new Map(),
    // Paths from each tool call's diff blocks, by call id, until the call fails.
    edits: new Map(),
    // The newest tool call's id, title and path; its updates refine the title and path.
    lastTool: null,
    lastToolLabel: null,
    sessionTitle: undefined,
  };
}

/**
 * @param {{ onProgress?: (message: string) => void, progressThrottleMs?: number }} [opts]
 */
export function makeTurnState({ onProgress, progressThrottleMs = 2000 } = {}) {
  const state = {
    ...freshFields(),
    thoughts: progressStream("thinking: ", onProgress, progressThrottleMs),
    messages: progressStream("Grok: ", onProgress, progressThrottleMs),

    reset() {
      Object.assign(state, freshFields());
      state.thoughts.reset();
      state.messages.reset();
    },

    text() {
      return state.resultChunks.join("");
    },

    resetResult() {
      if (state.resultChunks.length > 0) state.discardedResult = state.resultChunks.join("");
      state.resultChunks.length = 0;
    },

    // Uncapped: the model's output limit bounds it, and a cap would pass off a partial answer.
    appendResult(text) {
      state.resultChunks.push(text);
    },

    startTool(toolCallId, status) {
      if (toolCallId != null && !state.textBeforeTool.has(toolCallId)) state.textBeforeTool.set(toolCallId, state.text());
      state.sawToolCall = true;
      state.collectingPostToolResult = false;
      state.resetResult();
      if (toolCallId != null && !isTerminalToolStatus(status)) {
        state.activeToolCalls.add(toolCallId);
        // A fresh tool_call frame for a finished id is the agent reusing it, not history.
        state.finishedToolCalls.delete(toolCallId);
      }
      if (toolCallId != null && isTerminalToolStatus(status)) state.finishedToolCalls.add(toolCallId);
      if (isTerminalToolStatus(status) && state.activeToolCalls.size === 0) state.collectingPostToolResult = true;
    },

    updateToolStatus(toolCallId, status) {
      if (!status) return;
      if (toolCallId != null && !isTerminalToolStatus(status) && state.finishedToolCalls.has(toolCallId)) return;
      if (!state.sawToolCall) {
        state.sawToolCall = true;
        state.resetResult();
      }
      if (isTerminalToolStatus(status)) {
        if (toolCallId != null) {
          state.activeToolCalls.delete(toolCallId);
          state.finishedToolCalls.add(toolCallId);
        }
        if (state.activeToolCalls.size === 0 && !state.collectingPostToolResult) {
          // Drops text emitted while tools ran. Guarded so a duplicate or late terminal update
          // cannot wipe a collected final message.
          state.resetResult();
          state.collectingPostToolResult = true;
        }
      } else {
        state.collectingPostToolResult = false;
        state.resetResult();
        if (toolCallId != null) state.activeToolCalls.add(toolCallId);
      }
    },

    // A chunk belongs in the result before any tool ran or after the last one finished.
    collectingResult() {
      return !state.sawToolCall || (state.collectingPostToolResult && state.activeToolCalls.size === 0);
    },

    todoLabel() {
      const entries = state.planEntries.filter((t) => typeof t?.content === "string");
      if (!entries.length) return null;
      const i = entries.findIndex((t) => t.status === "in_progress");
      if (i !== -1) return `todo ${i + 1}/${entries.length}: ${entries[i].content}`;
      const done = entries.filter((t) => t.status === "completed").length;
      return `todos ${done}/${entries.length} complete`;
    },

    recordPlan(entries) {
      state.planEntries = entries;
      const label = state.todoLabel();
      if (label) { try { onProgress?.(label.slice(0, 200)); } catch {} }
    },

    recordQuestions(questions, toolCallId) {
      for (const q of Array.isArray(questions) ? questions : []) {
        if (typeof q?.question !== "string" || !q.question.trim()) continue;
        // An agent that asks again in the same turn repeats itself; one copy is handed back.
        if (state.questions.some((known) => known.question === q.question)) continue;
        // An option's description, when the agent gives one, rides in the same string.
        const options = (Array.isArray(q.options) ? q.options : []).filter((o) => typeof o?.label === "string")
          .map((o) => (typeof o.description === "string" && o.description.trim() ? `${o.label} — ${o.description}` : o.label));
        state.questions.push({ question: q.question, options, ...(q.multiSelect === true ? { multiSelect: true } : {}) });
      }
      if (state.questions.length && state.questionLeadIn === undefined) state.questionLeadIn = state.textBeforeTool.get(toolCallId) ?? state.text();
    },

    recordBackgroundTask(update) {
      if (update?.sessionUpdate === "task_completed") state.backgroundTasks.delete(update.task_snapshot?.task_id);
      const id = update?.task_id;
      if (update?.sessionUpdate !== "task_backgrounded" || typeof id !== "string") return;
      state.backgroundTasks.set(id, typeof update.command === "string" && update.command ? update.command.slice(0, 200) : `task ${id}`);
    },

    recordEdit(toolCallId, path) {
      const paths = state.edits.get(toolCallId) ?? new Set();
      state.edits.set(toolCallId, paths.add(path));
    },

    touchedPaths() {
      return [...new Set([...state.edits.values()].flatMap((paths) => [...paths]))];
    },

    recordPlanHandoff(planContent) {
      if (typeof planContent !== "string" || !planContent.trim()) return;
      state.planHandoff = planContent;
      // Text so far led up to the plan; only what the agent says after it joins the result.
      state.resetResult();
    },
  };
  return state;
}
