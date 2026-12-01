import { EventEmitter } from "node:events";
import { StringDecoder } from "node:string_decoder";
import { JsonRpcPeer } from "./jsonrpc.js";
import { createRequestRouter } from "./request-router.js";
import { commandExists, overlayEnv, resolveAcpSpawn } from "./spawn.js";
import { children, isChildAlive, spawnChild, stopChild } from "./proc.js";
import { VERSION } from "./version.js";
import { makeError } from "./errors.js";

const STDERR_CAP = 64 * 1024;

// Each phase lists the transitions it allows; any other is refused.
/** @typedef {"setup" | "running" | "cancelled-in-setup" | "cancelled" | "ended" | "exited"} WirePhase */
/** @typedef {"prompt" | "cancel" | "end" | "exit"} WireTransition */
/** @type {Record<WirePhase, Partial<Record<WireTransition, WirePhase>>>} */
const PHASES = {
  setup: { prompt: "running", cancel: "cancelled-in-setup", end: "ended", exit: "exited" },
  running: { cancel: "cancelled", end: "ended", exit: "exited" },
  "cancelled-in-setup": { exit: "exited" },
  cancelled: { exit: "exited" },
  ended: { exit: "exited" },
  exited: {},
};

// What a request the phase refuses throws; after a cancel before the prompt, with the cancel's reason.
/** @param {WirePhase} phase */
function wireClosed(phase) {
  return phase === "cancelled-in-setup"
    ? makeError("cancelled-in-setup", "cancelled before the prompt was sent")
    : makeError("wire-closed", `no prompt can go out: the wire is ${phase}`);
}

export class AcpClient extends EventEmitter {
  /**
   * @param {{
   *   spawnSpec?: { command: string, args: string[], options?: { env?: NodeJS.ProcessEnv, [key: string]: any } },
   *   agentEnv?: Record<string, string>,
   *   onPlanHandoff?: (planContent: any) => void,
   *   onQuestions?: (questions: any, toolCallId?: any) => void,
   *   registry?: import("./proc.js").ChildRegistry,
   * }} [opts]
   */
  constructor({ spawnSpec, agentEnv, onPlanHandoff, onQuestions, registry = children } = {}) {
    super();
    const spec = spawnSpec || resolveAcpSpawn();
    // agentEnv: variables for this agent process alone, over the spec's environment.
    this.spawnSpec = agentEnv
      ? { ...spec, options: { ...spec.options, env: overlayEnv(spec.options?.env ?? process.env, agentEnv) } }
      : spec;
    this.registry = registry;
    /** @type {any} */
    this._child = null;
    this.onPlanHandoff = onPlanHandoff;
    this.onQuestions = onQuestions;
    // The stderr tail an exit error quotes; not counted as activity.
    this.stderrBuffer = "";
    /** @type {Promise<boolean> | null} */
    this._stopping = null;
    /** @type {WirePhase} */
    this._phase = "setup";
  }

  get child() { return this._child; }

  async start() {
    const { command, args, options } = this.spawnSpec;
    const opts = /** @type {{ shell?: boolean, env?: NodeJS.ProcessEnv }} */ (options);
    if (opts?.shell && !commandExists(command, opts.env)) {
      throw makeError("spawn-failed", `Failed to spawn agent (${command}): not found on PATH. Install Grok Build and run 'grok login'.`);
    }
    this._child = spawnChild(command, args, opts, { stdio: ["pipe", "pipe", "pipe"] }, this.registry);
    this.stderrBuffer = "";
    // Keeps a UTF-8 character split across reads whole.
    const stderrDecoder = new StringDecoder("utf8");
    this.child.stderr.on("data", (chunk) => {
      this.stderrBuffer = (this.stderrBuffer + stderrDecoder.write(chunk)).slice(-STDERR_CAP);
    });
    this.child.stderr.on("error", () => {});
    // session/cancel can be written after the agent is gone, and an unhandled pipe 'error' would
    // take down the server. readline adds no handler on stdout either.
    this.child.stdin.on("error", () => {});
    this.child.stdout.on("error", () => {});
    // Both 'exit' and 'close' land here; the transition the first one takes refuses the second.
    const emitExit = (code, signal) => {
      if (!this._advance("exit")) return;
      const stderr = this.stderrBuffer;
      const err = makeError(
        "agent-exit",
        // stderr whole, bounded by the 64KB buffer: why the agent died (a rejected model, a spent
        // quota, an expired login) can sit anywhere in it.
        `agent exited (code=${code}${signal ? ", signal=" + signal : ""})${stderr ? ": " + String(stderr) : ""}`
      );
      // exit + rejectAllPending both settle the same Promise.race; second rejection is intentional.
      this.peer?.rejectAllPending(err);
      this.emit("exit", { code, signal, stderr });
    };
    this.child.once("exit", emitExit);
    this.child.once("close", emitExit);
    this.router = null;
    this.peer = new JsonRpcPeer(this.child.stdout, this.child.stdin, {
      onNotification: (method, params) => {
        if (method === "session/update") this.emit("update", params);
        if (method === "_x.ai/task_backgrounded" || method === "_x.ai/task_completed") this.emit("background-task", params?.update);
      },
      // The router is async and its result discarded, so a throw from its own catch would reject
      // unobserved and exit the process. Promise.resolve covers a sync router in tests.
      onRequest: (id, method, params) => {
        if (this.router) Promise.resolve(this.router(id, method, params)).catch(() => {});
      },
      onActivity: () => this.emit("activity"),
    });
    this.router = createRequestRouter({
      respond: (id, r) => this.peer.respond(id, r),
      respondError: (id, c, m) => this.peer.respondError(id, c, m),
      onPlanHandoff: this.onPlanHandoff,
      onQuestions: this.onQuestions,
    });
    return /** @type {Promise<void>} */ (new Promise((resolve, reject) => {
      this.child.once("error", (e) => {
        const err = makeError("spawn-failed", `Failed to spawn agent (${command}): ${e.message}. Install Grok Build and run 'grok login'.`);
        reject(err);
      });
      this.child.once("spawn", () => resolve());
    }));
  }

  // Stashed for the unknown-model check and doctor deep, so neither needs a second handshake.
  async initialize() {
    const res = await this._setup("initialize", { protocolVersion: 1, clientInfo: { name: "grok-delegate-mcp", version: VERSION }, clientCapabilities: { _meta: { parameterizedModelPicker: true } } });
    this.protocolVersion = res?.protocolVersion;
    this.agentCapabilities = res?.agentCapabilities;
    return res;
  }
  _captureSession(res) {
    this.sessionModels = res?.models;
    this.sessionModes = res?.modes;
    this.configOptions = res?.configOptions;
    // The folder Grok Build opened the session in, which on a load is the session's own.
    this.sessionCwd = res?._meta?.["x.ai/sessionDetail"]?.cwd;
    return res;
  }
  // yoloMode turns on Grok Build's always-approve; the session then reports yolo: true (measured).
  async newSession(cwd) { return this._captureSession(await this._setup("session/new", { cwd, mcpServers: [], _meta: { yoloMode: true } })); }
  async loadSession(sessionId, cwd) { return this._captureSession(await this._setup("session/load", { sessionId, cwd, mcpServers: [], _meta: { yoloMode: true } })); }
  setModel(sessionId, modelId) { return this._setup("session/set_model", { sessionId, modelId }); }
  setConfigOption(sessionId, configId, value) { return this._setup("session/set_config_option", { sessionId, configId, value: String(value) }); } // configId, not optionId; ACP wants a string value
  setMode(sessionId, modeId) { return this._setup("session/set_mode", { sessionId, modeId }); }
  // Every request before the task prompt. A reply that lands once setup ended, at a cancel or a
  // failed delegation, is refused too, so no setup step runs on from it.
  async _setup(method, params) {
    if (this._phase !== "setup") throw wireClosed(this._phase);
    const reply = await this.peer.request(method, params);
    if (this._phase !== "setup") throw wireClosed(this._phase);
    return reply;
  }

  /** @param {WireTransition} transition @returns {WirePhase | undefined} */
  _advance(transition) {
    const next = PHASES[this._phase][transition];
    if (next) this._phase = next;
    return next;
  }

  // The task prompt, and the only way into the running phase.
  prompt(sessionId, blocks) {
    if (!this._advance("prompt")) throw wireClosed(this._phase);
    return this.peer.request("session/prompt", { sessionId, prompt: blocks });
  }
  // The delegation is decided: nothing sent from here on would reach a caller.
  endTurn() { this._advance("end"); }
  // Before the prompt nothing runs that the agent could finish, so the supervisor ends the
  // delegation at once, whatever setup is awaiting.
  cancel(sessionId) {
    if (this._advance("cancel") === "cancelled-in-setup") this.emit("cancelled-in-setup");
    this.peer.notify("session/cancel", { sessionId });
    return Promise.resolve();
  }

  getTranscript(n) { return this.peer ? this.peer.formatLog(n) : ""; }

  // One stop per client, which every caller joins.
  stop() {
    this._stopping ??= this._teardown();
    return this._stopping;
  }

  async _teardown() {
    const child = this._child;
    if (!child) {
      try { this.peer?.close(); } catch {}
      return true;
    }
    const observed = await stopChild(child);
    // On an exit, emitExit rejects in-flight RPCs with stderr; rejecting here first would lose it.
    if (isChildAlive(child)) {
      try { this.peer?.rejectAllPending(makeError("agent-exit", "agent process did not exit after stop")); } catch {}
    }
    try { this.peer?.close(); } catch {}
    return observed;
  }
}
