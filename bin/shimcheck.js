#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { auditRepo } from "../src/audit.js";
import { formatHuman } from "../src/format.js";

const HELP_TEXT = `shimcheck v0.1.0
Cross-file Node.js runtime, package-manager, lockfile, CI, and Dockerfile contract checker.

Usage:
  shimcheck [dir] [options]

Options:
  --json       Print structured JSON report
  --quiet, -q  Print only findings (silent on pass)
  --strict     Exit 1 if unresolved dynamic pins exist
  --no-color   Disable ANSI colors
  --version    Print version
  --help, -h   Show this help
`;

function main() {
  const args = process.argv.slice(2);
  let targetDir = ".";
  let asJson = false;
  let quiet = false;
  let strict = false;
  let noColor = Boolean(process.env.NO_COLOR);

  for (const arg of args) {
    if (arg === "--help" || arg === "-h") {
      process.stdout.write(HELP_TEXT);
      process.exit(0);
    }
    if (arg === "--version" || arg === "-v") {
      process.stdout.write("0.1.0\n");
      process.exit(0);
    }
    if (arg === "--json") {
      asJson = true;
      continue;
    }
    if (arg === "--quiet" || arg === "-q") {
      quiet = true;
      continue;
    }
    if (arg === "--strict") {
      strict = true;
      continue;
    }
    if (arg === "--no-color") {
      noColor = true;
      continue;
    }
    if (arg.startsWith("-")) {
      process.stderr.write(`Unknown option: ${arg}\n`);
      process.exit(2);
    }
    targetDir = arg;
  }

  const resolved = path.resolve(targetDir);
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
    process.stderr.write(`Directory not found: ${resolved}\n`);
    process.exit(2);
  }

  const report = auditRepo(resolved);
  const failed = report.counts.errors > 0 || (strict && report.counts.unresolved > 0);

  if (asJson) {
    process.stdout.write(JSON.stringify(report, null, 2) + "\n");
  } else {
    const useColor = !noColor && Boolean(process.stdout.isTTY);
    const out = formatHuman(report, { useColor, quiet });
    if (out) process.stdout.write(out + "\n");
  }

  process.exit(failed ? 1 : 0);
}

main();
