import net from "node:net";
import readline from "node:readline";

// The test's end of scripted-agent.js: every frame the bridge sent, in order, and a way back.
export class ScriptedAgent {
  static async listen() {
    const agent = new ScriptedAgent();
    await new Promise((resolve) => agent.server.listen(0, "127.0.0.1", () => resolve(undefined)));
    return agent;
  }
  constructor() {
    this.received = [];
    this.alive = false;
    this.onFrame = (_frame) => {};
    this.gone = new Promise((resolve) => { this._gone = resolve; });
    this.server = net.createServer({ noDelay: true }, (socket) => {
      this.socket = socket;
      this.alive = true;
      socket.on("error", () => {});
      socket.on("close", () => { this.alive = false; this.server.close(); this._gone(); });
      // readline re-emits the socket's error, a reset when the bridge kills the agent.
      readline.createInterface({ input: socket }).on("error", () => {}).on("line", (line) => {
        const frame = JSON.parse(line);
        this.received.push(frame);
        this.onFrame(frame);
      });
    });
  }
  get port() { return /** @type {net.AddressInfo} */ (this.server.address()).port; }
  send(command) { if (this.alive) this.socket.write(JSON.stringify(command) + "\n"); }
  reply(frame, result) { this.send({ jsonrpc: "2.0", id: frame.id, result }); }
  fail(frame, code, text, data) {
    this.send({ jsonrpc: "2.0", id: frame.id, error: { code, message: text, ...(data === undefined ? {} : { data }) } });
  }
  update(sessionId, update) { this.send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update } }); }
  exit(code) { this.send({ exit: code }); }
}
