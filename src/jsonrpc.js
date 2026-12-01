import readline from "node:readline";
import { makeError } from "./errors.js";

const FRAME_CAP = 2048;

// Depth for an unparseable CURSOR_DELEGATE_TRANSCRIPT; it bounds what lands in the caller's context.
const TRANSCRIPT_DEFAULT_FRAMES = 50;

// Frames CURSOR_DELEGATE_TRANSCRIPT asks for: unset or blank is none, a number is the count
// (0 = none), anything else ("true", "yes") is on at the default depth.
export function transcriptFrames(raw = process.env.CURSOR_DELEGATE_TRANSCRIPT) {
  if (raw === undefined || raw.trim() === "") return 0;
  const n = Number(raw);
  if (!Number.isFinite(n)) return TRANSCRIPT_DEFAULT_FRAMES;
  return Math.max(0, Math.floor(n));
}

export class JsonRpcPeer {
  /**
   * @param {import("node:stream").Readable} input
   * @param {import("node:stream").Writable} output
   * @param {{
   *   onNotification?: (method: string, params: any) => void,
   *   onRequest?: (id: any, method: string, params: any) => void,
   *   onActivity?: () => void,
   * }} handlers
   */
  constructor(input, output, { onNotification, onRequest, onActivity } = {}) {
    this.output = output;
    this.onNotification = onNotification || (() => {});
    this.onRequest = onRequest || (() => {});
    this.onActivity = onActivity || (() => {});
    this.nextId = 1;
    this.pending = new Map();
    // Only the opt-in failure transcript reads these frames, so only as many as it shows are kept.
    this._logSize = transcriptFrames();
    this._log = [];
    this.rl = readline.createInterface({ input });
    // readline re-emits the stream's error as its own, which acp-client's stdout handler does not
    // cover; unhandled, it would take down the server.
    this.rl.on("error", () => {});
    this.rl.on("line", (line) => this._onLine(line));
  }

  _record(dir, line) {
    if (!this._logSize) return;
    this._log.push({ t: Date.now(), dir, line: line.length > FRAME_CAP ? line.slice(0, FRAME_CAP) : line });
    if (this._log.length > this._logSize) this._log.shift();
  }

  getLog() { return [...this._log]; }

  formatLog(n) {
    const entries = n !== undefined ? this._log.slice(-n) : this._log;
    return entries.map((e) => `${new Date(e.t).toISOString()} ${e.dir} ${e.line}`).join("\n");
  }

  _onLine(line) {
    this._record("in", line);
    if (!line.trim()) return;
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    if (msg === null || typeof msg !== "object" || Array.isArray(msg)) return;
    // Only a parsed frame is activity; a blank line or launcher banner is not.
    this.onActivity();
    const hasId = msg.id !== undefined && msg.id !== null;
    if (hasId && (msg.result !== undefined || msg.error !== undefined)) {
      // Keyed by string: a peer that echoes "1" for the id 1 is answering that request.
      const key = String(msg.id);
      const p = this.pending.get(key);
      if (p) {
        this.pending.delete(key);
        // error.message is a bare "Invalid params" or "Path not found."; the reason is in error.data:
        // an object's message (Cursor CLI) or detail, or the string itself (Grok Build).
        if (msg.error) {
          const data = msg.error.data;
          const detail = typeof data === "string" ? data : data?.message ?? data?.detail;
          const summary = msg.error.message || "rpc error";
          const text = typeof detail === "string" && detail ? `${summary.replace(/[.:]\s*$/, "")}: ${detail}` : summary;
          p.reject(makeError(undefined, text, { code: msg.error.code, method: p.method, dataCode: data?.code }));
        }
        else p.resolve(msg.result);
      }
    } else if (msg.method && hasId) {
      this.onRequest(msg.id, msg.method, msg.params);
    } else if (msg.method) {
      this.onNotification(msg.method, msg.params);
    }
  }

  _write(obj) {
    const serialized = JSON.stringify(obj) + "\n";
    this._record("out", serialized);
    this.output.write(serialized);
  }

  request(method, params) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(String(id), { resolve, reject, method });
      this._write({ jsonrpc: "2.0", id, method, params });
    });
  }

  notify(method, params) { this._write({ jsonrpc: "2.0", method, params }); }
  respond(id, result) { this._write({ jsonrpc: "2.0", id, result }); }
  respondError(id, code, message) { this._write({ jsonrpc: "2.0", id, error: { code, message } }); }

  rejectAllPending(err) {
    for (const p of this.pending.values()) p.reject(err);
    this.pending.clear();
  }

  close() { this.rl.close(); }
}
