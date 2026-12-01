import { test } from "node:test";
import assert from "node:assert/strict";
import process from "node:process";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { cp, mkdir, writeFile } from "node:fs/promises";
import { mkdtemp } from "./fixtures/temp-dir.mjs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_HARD_CAP_MS } from "../src/session-supervisor.js";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const read = (rel) => JSON.parse(readFileSync(resolve(ROOT, rel), "utf8"));
const pkg = read("package.json");
const pin = `grok-delegate-mcp@${pkg.version}`;
// Copilot and Antigravity install this whole repository as the plugin and spawn its server
// there. `npx -y <pin>` in that folder matches the pin to this package.json, finds no
// node_modules/.bin, and the server never starts. An npm alias spec has no package name, so npx
// skips the local match and fetches the exact pinned version.
const npxPin = `npm:${pin}`;
const pluginName = "grok-delegate";
const serverName = "grok-delegate";
const marketplaceName = "grok-delegate-mcp";

test("Codex plugin manifest references real portable components", () => {
  const manifestPath = resolve(ROOT, ".codex-plugin/plugin.json");
  const manifest = read(".codex-plugin/plugin.json");
  assert.equal(manifest.name, pluginName);
  assert.match(manifest.version, /^\d+\.\d+\.\d+$/);

  for (const field of ["skills"]) {
    assert.match(manifest[field], /^\.\//);
    assert.ok(existsSync(resolve(dirname(manifestPath), "..", manifest[field])), `${field} path must exist`);
  }
  assert.equal(manifest.mcpServers[serverName].command, "npx");
  assert.deepEqual(manifest.mcpServers[serverName].args, ["-y", npxPin]);
  // Codex ends a tool call after 300s of wall-clock time unless the server entry sets
  // tool_timeout_sec, and progress notifications do not extend it. The hard-cap timer starts
  // after Codex's clock, so the margin lets the structured hard-cap error arrive first.
  const toolTimeoutSec = manifest.mcpServers[serverName].tool_timeout_sec;
  // A quoted value would pass the comparison below by coercion; Codex drops the whole server.
  assert.ok(Number.isFinite(toolTimeoutSec), "Codex tool_timeout_sec must be a JSON number");
  assert.ok(
    toolTimeoutSec * 1000 >= DEFAULT_HARD_CAP_MS + 60000,
    "Codex tool_timeout_sec must exceed the bridge hard cap by at least a minute"
  );
  for (const field of ["composerIcon", "logo", "logoDark"]) {
    const target = resolve(dirname(manifestPath), "..", manifest.interface[field]);
    assert.ok(existsSync(target), `${field} asset must exist`);
    assert.deepEqual([...readFileSync(target).subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
  }
  assert.deepEqual(manifest.interface.capabilities, ["Read", "Write"]);
});

test("Codex interface metadata uses accepted manifest fields", () => {
  // Codex's plugin validator rejects unknown interface keys. Keep this contract in npm test
  // so CI catches it without depending on a maintainer's locally installed Python validator.
  // https://developers.openai.com/plugins/build/plugins
  const allowed = new Set([
    "displayName", "shortDescription", "longDescription", "developerName", "category",
    "capabilities", "websiteURL", "privacyPolicyURL", "termsOfServiceURL", "brandColor",
    "composerIcon", "logo", "logoDark", "screenshots", "defaultPrompt", "default_prompt",
  ]);
  const unknown = Object.keys(read(".codex-plugin/plugin.json").interface)
    .filter((key) => !allowed.has(key));
  assert.deepEqual(unknown, [], "Codex rejects unsupported interface metadata");
});

test("Antigravity plugin manifest and MCP config reference real files and outlast the bridge hard cap", () => {
  const manifest = read(".antigravity-plugin/plugin.json");
  assert.equal(manifest.name, "delegate-to-grok");
  assert.match(manifest.version, /^\d+\.\d+\.\d+$/);

  const logo = resolve(ROOT, manifest.logo);
  assert.ok(existsSync(logo), "logo asset must exist");
  assert.deepEqual([...readFileSync(logo).subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
  assert.ok(existsSync(resolve(ROOT, "skills")), "default skills/ directory must exist");

  const config = read("mcp_config.json");
  assert.deepEqual(Object.keys(config), ["mcpServers"]);
  const server = config.mcpServers[serverName];
  assert.ok(server, `mcp_config.json must define the ${serverName} server`);
  assert.equal(server.command, "npx");
  assert.deepEqual(server.args, ["-y", npxPin]);
  // Antigravity ends a tool call after 180 s unless the server entry sets timeoutSeconds, and
  // progress notifications do not extend it. The hard-cap timer starts after Antigravity's
  // clock, so the margin lets the structured hard-cap error arrive first.
  const timeoutSec = server.timeoutSeconds;
  // The schema types timeoutSeconds as an integer; a quoted value would pass the comparison
  // below by coercion.
  assert.ok(Number.isInteger(timeoutSec), "Antigravity timeoutSeconds must be a JSON integer");
  assert.ok(
    timeoutSec * 1000 >= DEFAULT_HARD_CAP_MS + 60000,
    "Antigravity timeoutSeconds must exceed the bridge hard cap by at least a minute"
  );
  // Antigravity hands a background call back to the model at once and wakes it with the result.
  assert.deepEqual(server.tools, { delegate: { background: "always" } });
});

test("Antigravity plugin manifest uses accepted schema fields", () => {
  // The manifest schema sets additionalProperties: false and has no mcpServers field; servers
  // live in mcp_config.json. Keep this contract in npm test so CI catches it without the
  // Antigravity CLI installed.
  // https://antigravity.google/docs/build-plugins
  const allowed = new Set([
    "$schema", "name", "displayName", "description", "version", "disabled", "logo",
    "suggestedPrompts", "skills", "author", "homepage", "repository", "license", "keywords",
    "extensions",
  ]);
  const manifest = read(".antigravity-plugin/plugin.json");
  assert.deepEqual(Object.keys(manifest).filter((key) => !allowed.has(key)), [], "unsupported manifest keys");
  assert.deepEqual(Object.keys(manifest.author).filter((key) => !["name", "email", "url"].includes(key)), []);
  assert.ok(manifest.suggestedPrompts.length <= 3, "suggestedPrompts holds at most 3 entries");

  // Marketplace submission requires `agy plugin validate --strict` to pass and a name and
  // displayName that do not lead with "Antigravity", "Gemini", "Claude", or "Cursor". Only this
  // manifest carries the Antigravity name; the other hosts keep `grok-delegate`.
  for (const value of [manifest.name, manifest.displayName]) {
    assert.doesNotMatch(value, /^(antigravity|gemini|claude|cursor)/i, `${value} leads with a reserved name`);
  }
  // Antigravity reads a root plugin.json as a second manifest and strict validation fails on
  // "ignored: .antigravity-plugin/plugin.json takes precedence".
  assert.ok(!existsSync(resolve(ROOT, "plugin.json")), "Copilot's manifest belongs in .github/plugin/");
});

test("marketplaces and Copilot plugin point at the intended package", () => {
  const codexMarketplace = read(".agents/plugins/marketplace.json");
  const codexEntry = codexMarketplace.plugins[0];
  const codexManifest = read(".codex-plugin/plugin.json");
  const readme = readFileSync(resolve(ROOT, "README.md"), "utf8");
  const selector = `${codexEntry.name}@${codexMarketplace.name}`;
  assert.equal(codexMarketplace.name, marketplaceName);
  assert.equal(codexEntry.name, pluginName);
  assert.equal(codexEntry.name, codexManifest.name);
  assert.notEqual(codexEntry.name, codexMarketplace.name);
  assert.match(readme, new RegExp(`/plugin install ${selector}`));
  assert.match(readme, new RegExp(`codex plugin add ${selector}`));
  assert.equal(codexEntry.source.source, "url");
  assert.match(codexEntry.source.url, /^https:\/\/github\.com\/andreilungeanu\//);
  assert.equal(codexEntry.policy.installation, "AVAILABLE");
  assert.equal(codexEntry.policy.authentication, "ON_INSTALL");

  const copilot = read(".github/plugin/plugin.json");
  assert.equal(copilot.name, pluginName);
  assert.equal(resolve(ROOT, copilot.logo), resolve(ROOT, read(".claude-plugin/plugin.json").icon));
  assert.ok(existsSync(resolve(ROOT, copilot.skills)));
  assert.ok(existsSync(resolve(ROOT, copilot.mcpServers)));
  const copilotMcp = read(".mcp.copilot.json");
  assert.deepEqual(copilotMcp[serverName].args, ["-y", npxPin]);

  const copilotMarketplace = read(".github/plugin/marketplace.json");
  assert.equal(copilotMarketplace.name, marketplaceName);
  assert.equal(copilotMarketplace.plugins[0].name, pluginName);
  assert.equal(copilotMarketplace.plugins[0].name, copilot.name);
  assert.equal(copilotMarketplace.plugins[0].source, "./");
});

test("Claude plugin launches bundled code and bootstraps its runtime dependencies", () => {
  const manifest = read(".claude-plugin/plugin.json");
  const marketplace = read(".claude-plugin/marketplace.json");
  assert.equal(manifest.name, pluginName);
  assert.equal(marketplace.name, marketplaceName);
  assert.equal(marketplace.plugins[0].name, manifest.name);
  assert.notEqual(marketplace.plugins[0].name, marketplace.name);
  assert.equal(manifest.mcpServers, "./.claude-plugin/mcp.json");
  assert.equal(manifest.hooks, "./.claude-plugin/hooks.json");

  // Anthropic's plugin directory reads `icon` from this manifest; Claude Code ignores it.
  const icon = resolve(ROOT, manifest.icon);
  assert.ok(existsSync(icon), "icon asset must exist");
  assert.deepEqual([...readFileSync(icon).subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);

  const claudeMcp = read(".claude-plugin/mcp.json");
  const server = claudeMcp.mcpServers[serverName];
  assert.equal(server.command, "node");
  assert.deepEqual(server.args, ["${CLAUDE_PLUGIN_ROOT}/src/server.js"]);

  const listed = new Set(marketplace.plugins.map((entry) => entry.name));
  // Claude Code follows a chain of renames from the oldest name.
  const lastName = (name, seen = new Set()) => {
    assert.ok(!seen.has(name), `rename chain loops at ${name}`);
    return name in marketplace.renames && marketplace.renames[name] !== null ? lastName(marketplace.renames[name], seen.add(name)) : name;
  };
  for (const from of Object.keys(marketplace.renames)) {
    assert.ok(!listed.has(from), `renamed-from ${from} must not still be a plugin entry`);
    const to = lastName(from);
    assert.ok(marketplace.renames[to] === null || listed.has(to), `rename ${from} must terminate at null or a listed plugin`);
  }
  assert.equal(lastName("cursor-delegate-mcp"), pluginName);
  assert.equal(lastName("cursor-delegate"), pluginName);

  const hooks = read(".claude-plugin/hooks.json");
  const command = hooks.hooks.SessionStart[0].hooks[0].command;
  assert.match(command, /\.claude-plugin\/ensure-deps\.mjs/);
  assert.ok(existsSync(resolve(ROOT, ".claude-plugin/ensure-deps.mjs")));
});

test("no command shares a skill's name", () => {
  // Claude Code lists both as /grok-delegate:<name> and loads the command, so the
  // skill's workflow never reaches the caller.
  for (const name of readdirSync(resolve(ROOT, "skills"))) {
    assert.ok(!existsSync(resolve(ROOT, "commands", `${name}.md`)), `commands/${name}.md hides skills/${name}`);
  }
});

// Copilot CLI reads a root .mcp.json regardless of the manifest, and Codex
// auto-discovers hooks/hooks.json even when the Codex manifest omits hooks.
// Claude-only config must therefore never live at those conventional paths.
test("no Claude-only config at paths other hosts auto-discover", () => {
  assert.ok(!existsSync(resolve(ROOT, ".mcp.json")), ".mcp.json at the repo root leaks into Copilot installs");
  assert.ok(!existsSync(resolve(ROOT, "hooks/hooks.json")), "hooks/hooks.json is auto-discovered by Codex");
});

// The bootstrap hook, run rather than read. Its dependencies are the names the server
// imports, resolved from local directories so the install is offline and fast: an empty
// dependency set cannot tell a working hook from one that exits 0 having installed nothing.
const FIXTURES = { "@modelcontextprotocol/server": "sdk", zod: "zod" };

const buildProbe = async (prepare) => {
  const root = await mkdtemp(join(tmpdir(), "cdm-plugin-"));
  await mkdir(join(root, ".claude-plugin"));
  await cp(resolve(ROOT, ".claude-plugin/ensure-deps.mjs"), join(root, ".claude-plugin/ensure-deps.mjs"));

  const dependencies = {};
  for (const [name, dir] of Object.entries(FIXTURES)) {
    await mkdir(join(root, "fixtures", dir), { recursive: true });
    await writeFile(join(root, "fixtures", dir, "package.json"), JSON.stringify({ name, version: "1.0.0" }), "utf8");
    dependencies[name] = `file:./fixtures/${dir}`;
  }
  await writeFile(
    join(root, "package.json"),
    JSON.stringify({ name: "cdm-plugin-probe", version: "1.0.0", private: true, dependencies }),
    "utf8"
  );

  if (prepare) await prepare(root);
  return root;
};

const runHook = (root) =>
  promisify(execFile)(process.execPath, [join(root, ".claude-plugin", "ensure-deps.mjs")], { timeout: 120_000 });

const importable = (root, name) => existsSync(join(root, "node_modules", name, "package.json"));

test("the SessionStart hook can spawn npm on this platform", async () => {
  // npm.cmd is a batch file, and Node refuses to spawn one without a shell — the failure is
  // `spawnSync npm.cmd EINVAL` on the first session after a plugin install, before doctor
  // exists to report it. Only a real spawn catches that, so this runs the hook.
  const root = await buildProbe();
  const { stdout } = await runHook(root);

  assert.doesNotMatch(stdout, /dependency install failed/);
  for (const name of Object.keys(FIXTURES)) {
    assert.ok(importable(root, name), `${name} must be installed once the hook returns`);
  }
});

// Claude Code adds a SessionStart hook's stdout to the session's context and never shows Claude
// the stderr of one that exits 0, so npm's install summary belongs on stderr.
test("the SessionStart hook keeps npm's output off stdout", async () => {
  const root = await buildProbe();
  const { stdout, stderr } = await runHook(root);
  assert.equal(stdout, "", "nothing from the install may reach the session context");
  assert.match(stderr, /added \d+ packages?/, "npm's summary is still there to diagnose from");
  // Node 24 warns (DEP0190) when npm.cmd's arguments go as an array under shell:true.
  assert.doesNotMatch(stderr, /DEP0190/);
});

// npm writes a lockfile when it runs, so its absence is the observable proof the hook
// skipped and its presence the proof it did not.
const installRan = (root) => existsSync(join(root, "package-lock.json"));
const placeDep = async (root, name, complete) => {
  await mkdir(join(root, "node_modules", name), { recursive: true });
  if (complete) await writeFile(join(root, "node_modules", name, "package.json"), JSON.stringify({ name }), "utf8");
};

test("the dependency sentinel repairs every incomplete install", async () => {
  // A half-finished install leaves directories behind. Skipping on their bare existence keeps
  // the plugin broken on every later session, with the server still failing to import. Asserted
  // by running the hook rather than by reading it: the source can name a path in a comment and
  // still skip wrong.
  const complete = await buildProbe(async (root) => {
    for (const name of Object.keys(FIXTURES)) await placeDep(root, name, true);
  });
  await runHook(complete);
  assert.ok(!installRan(complete), "a complete install must be left alone");

  const bare = await buildProbe(async (root) => {
    await mkdir(join(root, "node_modules"), { recursive: true });
  });
  await runHook(bare);
  assert.ok(installRan(bare), "an empty node_modules must still install");

  // The SDK is only one of the names the server imports; an install that died after it and
  // before zod satisfies a check that names the SDK alone.
  const partialTree = await buildProbe(async (root) => {
    await placeDep(root, "@modelcontextprotocol/server", true);
  });
  await runHook(partialTree);
  assert.ok(installRan(partialTree), "a dependency missing beside the SDK must still install");
  assert.ok(importable(partialTree, "zod"), "the repair must land the missing dependency");

  // npm extracts into the package directory, so an interrupted unpack leaves the directory
  // present and its package.json absent.
  const partialPackage = await buildProbe(async (root) => {
    await placeDep(root, "@modelcontextprotocol/server", false);
    await placeDep(root, "zod", true);
  });
  await runHook(partialPackage);
  assert.ok(installRan(partialPackage), "a half-extracted dependency must still install");
  assert.ok(importable(partialPackage, "@modelcontextprotocol/server"), "the repair must complete the extraction");
});
