import process from "node:process";
import { existsSync, statSync } from "node:fs";
import { AcpClient } from "./acp-client.js";
import { commandExists, resolveAcpSpawn } from "./spawn.js";
import { children, spawnChild, stopChild } from "./proc.js";
import { readPackageVersion } from "./version.js";
import { describeOptions } from "./model-options.js";
import { DEFAULT_MODEL } from "./delegate.js";

const HANDSHAKE_TIMEOUT_MS = 15_000;
const PROBE_TIMEOUT_MS = 10_000;

/** Reported when set: each changes how the agent is launched or how long a run may take. */
const ENV_KNOBS = ["ACP_AGENT_COMMAND", "ACP_AGENT_ARGS", "CURSOR_DELEGATE_TRANSCRIPT", "CURSOR_DELEGATE_HANDSHAKE_MS", "CURSOR_DELEGATE_HARD_CAP_MS"];

function formatArg(value) {
  const s = String(value);
  if (!/[\s"]/.test(s)) return s;
  return `"${s.replace(/"/g, '\\"')}"`;
}

function formatCommand({ command, args }) {
  const bits = [formatArg(command), ...(args || []).map(formatArg)];
  return args?.length ? bits.join(" ") : formatArg(command);
}

function isJsLauncher(command) {
  const trimmed = String(command || "").replace(/^["']|["']$/g, "");
  return /\.(?:cjs|mjs|js)$/i.test(trimmed);
}

/**
 * Runs the launcher with cliArgs in place of the ACP subcommand (`acp`, or `agent` through
 * `stdio`), so a launcher prefix ("node index.js acp") still reaches the agent; with no such
 * token, cliArgs go alone. Time-boxed: doctor runs when delegation is already broken, and a
 * launcher that never answers must not hang it.
 * @param {{ command: string, args: string[], options?: any }} spawnSpec
 * @param {string[]} cliArgs
 * @param {number} timeoutMs
 * @param {{ signal?: AbortSignal, registry?: import("./proc.js").ChildRegistry, label?: string }} [opts]
 * @returns {Promise<{ found: boolean, code?: number | null, stdout?: string, error?: string }>}
 */
export function runAgentCli(spawnSpec, cliArgs, timeoutMs, { signal, registry = children, label = "probe" } = {}) {
  const { command, args, options } = spawnSpec;
  const launcher = String(command || "").replace(/^["']|["']$/g, "");
  const isJsScript = isJsLauncher(launcher);
  const execCommand = isJsScript ? process.execPath : command;
  const list = Array.isArray(args) ? args : [];
  const acpAt = list.findIndex((arg, i) => arg === "acp" || (arg === "agent" && list.includes("stdio", i + 1)));
  const fullArgs = [...(acpAt > 0 ? list.slice(0, acpAt) : []), ...cliArgs];
  const execArgs = isJsScript ? [launcher, ...fullArgs] : fullArgs;
  // Through a shell, a missing launcher still spawns (the shell does) and would read as found.
  if (options?.shell && !isJsScript && !commandExists(launcher, options.env)) return Promise.resolve({ found: false });
  const aborted = `${label} aborted by MCP host`;
  // Interrupted already, or shutting down: nothing is spawned, and found comes from the lookup alone.
  const notRun = (error) => Promise.resolve({ found: isJsScript ? existsSync(launcher) : commandExists(launcher, options?.env), error });
  if (signal?.aborted) return notRun(aborted);
  let child;
  try {
    child = spawnChild(execCommand, execArgs, options, { stdio: ["ignore", "pipe", "pipe"] }, registry);
  } catch (err) {
    return notRun(err.message);
  }
  return new Promise((resolve) => {
    let stdout = "";
    const finish = (result) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve(result);
    };
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    // Drained: a full pipe blocks a noisy launcher, which would then read as a timeout.
    child.stderr.on("data", () => {});
    child.stderr.on("error", () => {});
    child.on("error", () => finish({ found: false }));
    child.on("close", (code) => finish({ found: true, code, stdout }));
    // It spawned, so it is installed; it did not answer.
    const timer = setTimeout(() => {
      stopChild(child);
      finish({ found: true, error: `${label} timed out after ${timeoutMs}ms` });
    }, timeoutMs);
    const onAbort = () => {
      stopChild(child);
      finish({ found: true, error: aborted });
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * @param {{ command: string, args: string[], options?: any }} spawnSpec
 * @param {number} [timeoutMs]
 * @param {{ signal?: AbortSignal, registry?: import("./proc.js").ChildRegistry }} [opts]
 */
export async function probeAgentVersion(spawnSpec, timeoutMs = PROBE_TIMEOUT_MS, opts = {}) {
  const run = await runAgentCli(spawnSpec, ["--version"], timeoutMs, { ...opts, label: "version probe" });
  if (run.error) return { found: run.found, version: null, error: run.error };
  if (!run.found) return { found: false, version: null };
  return run.code === 0
    ? { found: true, version: run.stdout?.trim() || null }
    : { found: true, version: null, error: `version probe exited ${run.code}` };
}

function parseJson(run) {
  if (run.code !== 0 && !run.stdout) return null;
  try { return JSON.parse(run.stdout ?? ""); } catch { return null; }
}

// Grok Build 2.0.6 prints `grok 2.0.6 (945b2101f8a1, public 1.0.97) [unified]`.
function isGrokBuild(version) {
  return Number(/^grok (\d+)\./.exec(version)?.[1]) >= 2;
}

/** `grok whoami` for the login, `usage` for the plan and how much of it is used, `update --check` for a newer release. */
async function probeAccount(spawnSpec, timeoutMs, opts) {
  const ask = (...cliArgs) => runAgentCli(spawnSpec, cliArgs, timeoutMs, opts).then(parseJson);
  const [whoami, usage, update] = await Promise.all([
    ask("whoami", "--format", "json"),
    ask("usage", "--json"),
    ask("update", "--check", "--json"),
  ]);
  const signedIn = whoami?.isAuthenticated;
  // Each field only in the type the CLI prints it, so a changed shape drops out instead of misleading.
  const report = usage?.status === "ok" ? usage : undefined;
  const used = {
    ...(typeof report?.period === "string" && report.period ? { period: report.period } : {}),
    ...(Number.isFinite(report?.usedPercent) ? { usedPercent: Math.round(report.usedPercent * 10) / 10 } : {}),
    ...(typeof report?.resetsAt === "string" && report.resetsAt ? { resetsAt: report.resetsAt } : {}),
  };
  return {
    ...(Object.keys(used).length ? { usage: used } : {}),
    auth: {
      status: signedIn === true ? "ok" : signedIn === false ? "logged-out" : "unknown",
      ...(typeof report?.plan === "string" && report.plan ? { plan: report.plan } : {}),
    },
    latestVersion: update?.updateAvailable === true && typeof update.latestVersion === "string" ? update.latestVersion : null,
  };
}

function describeWorkspace(workspace, warnings) {
  let stat = null;
  try { stat = statSync(workspace); } catch {}
  const out = { path: workspace, exists: Boolean(stat), isDirectory: Boolean(stat?.isDirectory()) };
  if (!out.exists) warnings.push(`workspace does not exist: ${workspace}`);
  else if (!out.isDirectory) warnings.push(`workspace is not a directory: ${workspace}`);
  return out;
}

async function runDeepHandshake({ spawnSpec, clientFactory, workspace, timeoutMs, signal }) {
  if (signal?.aborted) return { session: { ok: false, error: "Handshake aborted by MCP host" } };
  const client = clientFactory({ spawnSpec });
  let timer;
  let onAbort;
  try {
    const work = (async () => {
      await client.start();
      await client.initialize();
      await client.newSession(workspace);
    })();
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        // Not awaited, so the timeout rejects on its deadline; the finally awaits the same stop.
        try { Promise.resolve(client.stop()).catch(() => {}); } catch {}
        reject(new Error(`Handshake timed out after ${timeoutMs}ms`));
      }, timeoutMs);
    });
    const aborted = new Promise((_, reject) => {
      onAbort = () => {
        try { Promise.resolve(client.stop()).catch(() => {}); } catch {}
        reject(new Error("Handshake aborted by MCP host"));
      };
      if (signal?.aborted) onAbort();
      else signal?.addEventListener("abort", onAbort, { once: true });
    });
    await Promise.race([work, timeout, aborted]);
    const available = (client.sessionModels?.availableModels ?? []).map((m) => m?.modelId).filter((id) => typeof id === "string");
    return {
      // Grok Build lists agent mode as `default`; reported under the name delegate's mode takes.
      session: { ok: true, modes: [...new Set((client.sessionModes?.availableModes ?? []).map((m) => (m?.id === "default" ? "agent" : m?.id)).filter(Boolean))] },
      models: {
        default: DEFAULT_MODEL,
        // null when the agent listed nothing: delegate checks nothing then either.
        defaultAvailable: available.length ? available.includes(DEFAULT_MODEL) : null,
        current: client.sessionModels?.currentModelId ?? null,
        available,
        // From session/new, for the current model only (another needs a set_model). name and
        // category identify an unfamiliar effort option; currentValue is the model's saved level.
        currentModelOptions: describeOptions(client.configOptions),
      },
    };
  } catch (err) {
    return { session: { ok: false, error: err?.message || String(err) } };
  } finally {
    clearTimeout(timer);
    if (onAbort) signal?.removeEventListener("abort", onAbort);
    // Awaited so doctor does not return with its agent still alive; a killed child exits in ms.
    try { await Promise.resolve(client.stop()); } catch {}
  }
}

/**
 * @param {{
 *   getClientInfo?: () => { capabilities?: any, version?: any, protocolVersion?: string },
 *   deep?: boolean,
 *   spawnSpec?: { command: string, args: string[], options?: object },
 *   clientFactory?: (opts: any) => any,
 *   workspace?: string,
 *   handshakeTimeoutMs?: number,
 *   probeTimeoutMs?: number,
 *   readVersion?: () => string,
 *   env?: NodeJS.ProcessEnv,
 *   signal?: AbortSignal,
 * }} [opts]
 */
export async function runDoctor({
  getClientInfo = () => ({ capabilities: {}, version: {} }),
  deep = false,
  spawnSpec = resolveAcpSpawn(),
  clientFactory = (opts) => new AcpClient(opts),
  workspace = process.cwd(),
  handshakeTimeoutMs = HANDSHAKE_TIMEOUT_MS,
  probeTimeoutMs = PROBE_TIMEOUT_MS,
  readVersion = readPackageVersion,
  env = process.env,
  signal,
} = {}) {
  const { version, protocolVersion } = getClientInfo();
  /** @type {string[]} */
  const warnings = [];
  const probe = await probeAgentVersion(spawnSpec, probeTimeoutMs, { signal });

  /** @type {Record<string, any>} */
  let auth = { status: "unknown" };
  /** @type {string | null} */
  let latestVersion = null;
  let usage;
  if (!probe.found) {
    warnings.push("grok not found. Install Grok Build and run `grok login`.");
  } else if (!probe.version) {
    warnings.push(`grok did not answer --version: ${probe.error}`);
  } else if (!isGrokBuild(probe.version)) {
    // No account command goes to another CLI: what `update` does there is unknown.
    warnings.push(
      `This release drives Grok Build 2.x; the launcher reported ${JSON.stringify(probe.version)}.`
      + " Switch with `cursor-agent update --channel grok`, or install Grok Build from https://docs.grok.com/build/whats-new."
    );
  } else {
    ({ auth, latestVersion, usage } = await probeAccount(spawnSpec, probeTimeoutMs, { signal }));
    if (auth.status === "logged-out") warnings.push("grok is not logged in. Run `grok login`.");
  }

  const agent = {
    found: probe.found,
    command: formatCommand(spawnSpec),
    version: probe.version,
    ...(probe.error ? { error: probe.error } : {}),
    ...(latestVersion ? { latestVersion } : {}),
  };
  if (agent.latestVersion) warnings.push(`grok ${agent.latestVersion} is available. Run \`grok update\`.`);

  /** @type {Record<string, any>} */
  const out = {
    plugin: { name: "cursor-delegate-mcp", version: readVersion() },
    client: {
      name: version?.name ?? null,
      version: version?.version ?? null,
      // The MCP revision the host speaks: 2026-07-28 or a 2025-era one.
      ...(typeof protocolVersion === "string" ? { protocolVersion } : {}),
    },
    agent,
    auth,
    ...(usage ? { usage } : {}),
    workspace: describeWorkspace(workspace, warnings),
  };
  const set = ENV_KNOBS.filter((name) => env[name] !== undefined);
  if (set.length) out.env = Object.fromEntries(set.map((name) => [name, env[name]]));
  out.warnings = warnings;

  if (deep) {
    const { session, models } = await runDeepHandshake({ spawnSpec, clientFactory, workspace, timeoutMs: handshakeTimeoutMs, signal });
    out.session = session;
    if (!session.ok) warnings.push(`The ACP handshake failed: ${session.error}`);
    if (models) {
      out.models = models;
      if (models.defaultAvailable === false) {
        warnings.push(`The default model ${DEFAULT_MODEL} is not among the models this account offers; a delegation that names no model runs the one the session opens on.`);
      }
    }
  }

  return out;
}
