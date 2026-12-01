import process from "node:process";
import { accessSync, constants, lstatSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

// Splits on whitespace outside quotes. A closed quote at an argument's start or after "=" groups
// and is removed (--log-file="C:\a b\x.log"); elsewhere it is a character (O'Brien). \ is literal.
export function splitArgs(raw) {
  const s = String(raw || "");
  const args = [];
  let i = 0;
  for (;;) {
    while (i < s.length && /\s/.test(s[i])) i++;
    if (i >= s.length) return args;
    let arg = "";
    while (i < s.length && !/\s/.test(s[i])) {
      const end = (s[i] === '"' || s[i] === "'") && (arg === "" || arg.endsWith("=")) ? s.indexOf(s[i], i + 1) : -1;
      if (end === -1) { arg += s[i++]; continue; }
      arg += s.slice(i + 1, end);
      i = end + 1;
    }
    args.push(arg);
  }
}

// On Windows cursor-agent writes hook commands as PowerShell but runs them in Git Bash when it sees
// MSYSTEM or a Git Bash SHELL, which a host in Git Bash (Claude Code) passes down; bash then blocks
// every hooked tool call. Without the two vars the agent uses PowerShell.
const WIN32_DROPPED_ENV = new Set(["MSYSTEM", "SHELL"]);

function agentEnv(env = process.env) {
  return Object.fromEntries(Object.entries(env).filter(([key]) => !WIN32_DROPPED_ENV.has(key.toUpperCase())));
}

// Windows matches a variable's name in any letter case; elsewhere another case is another variable.
const sameName = (a, b) => (process.platform === "win32" ? a.toUpperCase() === b.toUpperCase() : a === b);

/** env with vars set over it, in place of any spelling of the same names. */
export function overlayEnv(env, vars) {
  const names = Object.keys(vars);
  return { ...Object.fromEntries(Object.entries(env).filter(([key]) => !names.some((name) => sameName(key, name)))), ...vars };
}

// shell:true on win32 lets a .cmd launcher resolve, and means cmd.exe parses the command line.
// Safe only because both values come from the environment, already as trusted as this process.
// Never route host- or caller-supplied values into them: that is command injection.
export function resolveAcpSpawn() {
  const win32 = process.platform === "win32";
  const env = win32 ? agentEnv() : { ...process.env };
  // Grok Build's guide: an agent run from the managed install updates itself in the background
  // unless the first is set, and the second keeps a run out of the user's cross-session memory.
  // The user's own value stands for either.
  for (const [name, value] of [["GROK_DISABLE_AUTOUPDATER", "1"], ["GROK_MEMORY", "0"]]) {
    if (!Object.keys(env).some((key) => sameName(key, name))) env[name] = value;
  }
  const named = process.env.ACP_AGENT_COMMAND;
  // cursor-agent acp starts the same agent once the Cursor CLI has switched to Grok Build (measured).
  const grok = !named && commandExists("grok", env);
  const command = named || (grok ? "grok" : "cursor-agent");
  // --no-leader: Grok Build's guide has a shared leader process drop always-approve when it restarts.
  const args = process.env.ACP_AGENT_ARGS
    ? splitArgs(process.env.ACP_AGENT_ARGS)
    : grok ? ["agent", "--no-leader", "stdio"] : ["acp"];
  return { command, args, options: { shell: win32, env } };
}

// Under shell:true Node hands cmd.exe one unquoted line, so a value with a space or metacharacter
// splits there. Quoted at the spawn sites, so the spec keeps plain args. A value already holding a
// quote passes as given: cmd cannot nest them, and pre-quoted paths worked before. cmd still
// expands %VAR% inside quotes.
function cmdQuote(value) {
  const s = String(value);
  if (s.includes('"') || (s !== "" && !/[\s&|<>^(),;=]/.test(s))) return s;
  // Doubled so the child's argv parser does not read a trailing backslash as escaping the quote.
  return `"${s.replace(/(\\+)$/, "$1$1")}"`;
}

// Windows PowerShell 5.1 pastes each argument into the command line unescaped, drops an empty one,
// and quotes one only if it has whitespace outside an even count of ". Escaped for node's parser;
// with whitespace a quote goes as "", which keeps that count even and reads as " inside the quotes.
function escapeForPs51(arg) {
  if (arg === "") return '""';
  const spaced = /\s/.test(arg);
  const s = arg.replace(/(\\*)"/g, (_, bs) => `${bs}${bs}${spaced ? '""' : '\\"'}`);
  return spaced ? s.replace(/(\\+)$/, "$1$1") : s;
}

/**
 * What to hand spawn() for a spec, at each spawn site so doctor reads the spec as configured.
 * @param {string} command @param {string[]} args
 * @param {{ shell?: boolean | string, env?: NodeJS.ProcessEnv } | undefined} options
 */
export function spawnArgv(command, args, options) {
  if (!(options?.shell && process.platform === "win32")) return { command, args, options };
  const env = options.env || process.env;
  // cmd.exe opens a .ps1 with its file association, so a .ps1, or the one a forwarding .cmd runs,
  // goes to powershell.exe -File as cursor-agent.cmd does. Only x.ps1 itself: x.ps1.cmd stays cmd's.
  const name = String(command).replace(/^["']|["']$/g, "");
  const direct = /\.ps1$/i.test(name);
  const script = direct ? findCommand(name, env, true) : forwardedScript(findCommand(name, env), env);
  if (script) {
    const rootKey = Object.keys(env).find((k) => k.toUpperCase() === "SYSTEMROOT");
    const powershell = rootKey && env[rootKey]
      ? path.win32.join(env[rootKey], "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
      : "powershell.exe";
    return {
      command: powershell,
      // cursor-agent.ps1 passes $args on to node; a .ps1 named directly may read them itself.
      args: ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script, ...(direct ? args : args.map(escapeForPs51))],
      options: { ...options, shell: false },
    };
  }
  // One line and no args array: Node 24 warns (DEP0190) on args under shell:true.
  return { command: [command, ...args].map(cmdQuote).join(" "), args: [], options };
}

// The .ps1 a .cmd passes its args to (powershell ... -File "%~dp0x.ps1" %*, or a variable set from
// %~dp0), else null. cursor-agent.cmd and its copy agent.cmd do this; cmd.exe and their delayed
// expansion rewrite !, %VAR%, ^ and quotes in the args, and the .ps1 repeats their update step.
function forwardedScript(file, env) {
  if (!file || !/\.(cmd|bat)$/i.test(file)) return null;
  let text;
  try {
    if (statSync(file).size > 64 * 1024) return null;
    text = readFileSync(file, "latin1");
  } catch {
    return null;
  }
  const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const dirVars = [...text.matchAll(/^\s*set\s+"?(\w+)=%~dp0"?\s*$/gim)].map((m) => `%${m[1]}%`);
  const ownDir = ["%~dp0", ...dirVars].map(escape).join("|");
  const forwards = new RegExp(`powershell(?:\\.exe)?"?[^\\r\\n]*\\s-File\\s+"(?:${ownDir})\\\\?([^"\\\\/:\\r\\n]+\\.ps1)"\\s+%\\*`, "i");
  const target = text.match(forwards)?.[1];
  return target ? findCommand(path.join(path.dirname(file), target), env, true) : null;
}

// Through a shell the spawn always succeeds (cmd.exe exits 1, "is not recognized"), so a missing
// launcher is looked up first to report it as not installed. Mirrors cmd: a path as given, a bare
// name on each PATH entry, each with and without each PATHEXT extension. Pass the env the child
// gets: on win32, agentEnv().
export function commandExists(command, env = process.env) {
  return findCommand(command, env) !== null;
}

/** The file that lookup lands on, or null. exact skips the PATHEXT extensions. */
function findCommand(command, env, exact = false) {
  const name = String(command || "").replace(/^["']|["']$/g, "");
  if (!name) return null;
  const pathKey = Object.keys(env).find((k) => k.toUpperCase() === "PATH");
  const extKey = Object.keys(env).find((k) => k.toUpperCase() === "PATHEXT");
  const win32 = process.platform === "win32";
  // PATHEXT is cmd's, which runs no file without one of its extensions; elsewhere a launcher is
  // the name as given, with the execute bit.
  const pathext = String((extKey && env[extKey]) || ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean);
  const exts = exact || !win32 ? [""] : path.extname(name) ? ["", ...pathext] : pathext;
  const isFile = (p) => {
    try {
      if (!statSync(p).isFile()) return false;
      if (!win32) accessSync(p, constants.X_OK);
      return true;
    } catch (e) {
      // A Store app's alias (WindowsApps\pwsh.exe) is a link into a folder this user cannot stat,
      // so stat fails with EACCES, yet cmd runs it. A link to a missing file fails with ENOENT.
      if (process.platform !== "win32" || (e.code !== "EACCES" && e.code !== "EPERM")) return false;
      try { return lstatSync(p).isSymbolicLink(); } catch { return false; }
    }
  };
  const hit = (base) => {
    for (const ext of exts) {
      for (const p of [base + ext, base + ext.toLowerCase()]) if (isFile(p)) return p;
    }
    return null;
  };
  if (/[\\/]/.test(name)) return hit(name);
  const dirs = String((pathKey && env[pathKey]) || "").split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    const found = hit(path.join(dir.replace(/^"|"$/g, ""), name));
    if (found) return found;
  }
  return null;
}
