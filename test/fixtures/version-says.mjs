#!/usr/bin/env node
// Answers --version with its first argument, so a test names the version string doctor reads.
if (process.argv.includes("--version")) console.log(process.argv[2]);
else process.exit(2);
