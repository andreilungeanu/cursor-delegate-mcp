#!/usr/bin/env node
// Answers doctor's CLI probes in the shapes grok 2.0.6 prints: `--version`, `whoami --format json`,
// `usage --json`, `update --check --json`; any other call exits 2, as `about --format json` does.
// The first argument picks the account: "signed-in", "logged-out", "outdated", "version-only",
// "usage-error" (signed in, with a usage report the CLI marks failed), or
// "cursor-cli", a signed-in account behind a Cursor CLI version string.
// Each call is appended to the file ACCOUNT_STUB_LOG names.
import { appendFileSync } from "node:fs";
import process from "node:process";

const [mode, ...rest] = process.argv.slice(2);
const call = rest.join(" ");
if (process.env.ACCOUNT_STUB_LOG) appendFileSync(process.env.ACCOUNT_STUB_LOG, call + "\n");
const account = mode !== "version-only";
if (call === "--version") {
  console.log(mode === "cursor-cli" ? "2026.11.22-e9042b2" : "grok 2.0.6 (945b2101f8a1, public 1.0.97) [unified]");
} else if (account && call === "whoami --format json") {
  console.log(JSON.stringify({
    status: mode === "logged-out" ? "unauthenticated" : "authenticated",
    isAuthenticated: mode !== "logged-out",
    userInfo: { email: "someone@example.com" },
  }));
} else if (mode === "usage-error" && call === "usage --json") {
  console.log(JSON.stringify({ status: "error", plan: "Plus", period: "", usedPercent: 0, resetsAt: "" }));
} else if (account && mode !== "logged-out" && call === "usage --json") {
  console.log(JSON.stringify({ status: "ok", plan: "Plus", period: "weekly", usedPercent: 11.74358, resetsAt: "2026-12-03T17:58:22Z" }));
} else if (account && call === "update --check --json") {
  const latestVersion = mode === "outdated" ? "2.0.7" : "2.0.6";
  console.log(JSON.stringify({ currentVersion: "2.0.6", installedVersion: "2.0.6", latestVersion, updateAvailable: mode === "outdated" }));
} else {
  process.exit(2);
}
