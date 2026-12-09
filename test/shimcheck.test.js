import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { auditRepo } from "../src/audit.js";
import { intervalsOverlap, parseNodePin, parseSemverRange } from "../src/semver.js";

function withTempRepo(files, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shimcheck-test-"));
  try {
    for (const [relPath, content] of Object.entries(files)) {
      const full = path.join(dir, relPath);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content, "utf8");
    }
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("semver interval matching avoids false positives and catches real violations", () => {
  const ge2218 = parseSemverRange(">=22.18.0");
  assert.equal(intervalsOverlap(parseNodePin("24").intervals, ge2218.intervals), true);
  assert.equal(intervalsOverlap(parseNodePin("22").intervals, ge2218.intervals), true);
  assert.equal(intervalsOverlap(parseNodePin("22.18.0").intervals, ge2218.intervals), true);
  assert.equal(intervalsOverlap(parseNodePin("22.10.0").intervals, ge2218.intervals), false);
  assert.equal(intervalsOverlap(parseNodePin("20-alpine").intervals, ge2218.intervals), false);

  const bounded = parseSemverRange(">=20 <22");
  assert.equal(intervalsOverlap(parseNodePin("20.11.0").intervals, bounded.intervals), true);
  assert.equal(intervalsOverlap(parseNodePin("22.0.0").intervals, bounded.intervals), false);

  const unionRange = parseSemverRange("20 || 22");
  assert.equal(intervalsOverlap(parseNodePin("22.1.0").intervals, unionRange.intervals), true);
  assert.equal(intervalsOverlap(parseNodePin("18").intervals, unionRange.intervals), false);

  const codename = parseNodePin("lts/iron");
  assert.equal(codename.kind, "range");
  assert.equal(intervalsOverlap(codename.intervals, parseSemverRange(">=22").intervals), false);

  const symbolic = parseNodePin("lts/*");
  assert.equal(symbolic.kind, "unresolved");
});

test("catches multiple lockfiles and packageManager vs lockfile conflict", () => {
  withTempRepo(
    {
      "package.json": JSON.stringify({
        name: "app",
        packageManager: "npm@10.8.2",
        engines: { node: ">=20" },
      }),
      "package-lock.json": "{}",
      "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
    },
    (dir) => {
      const report = auditRepo(dir);
      const codes = report.findings.map((f) => f.code);
      assert.ok(codes.includes("LOCKFILE_MULTIPLE"));
    }
  );

  withTempRepo(
    {
      "package.json": JSON.stringify({
        name: "app",
        packageManager: "npm@10.8.2",
      }),
      "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
    },
    (dir) => {
      const report = auditRepo(dir);
      assert.equal(report.status, "fail");
      assert.ok(report.findings.some((f) => f.code === "PM_LOCKFILE_MISMATCH"));
    }
  );
});

test("catches Dockerfile missing COPY lockfile + PM mismatch (anyResume-AI pattern)", () => {
  withTempRepo(
    {
      "package.json": JSON.stringify({
        name: "anyresume",
        packageManager: "npm@10.8.2",
        engines: { node: ">=20.0.0" },
        scripts: { build: "next build" },
      }),
      "package-lock.json": "{}",
      Dockerfile: `FROM node:20-alpine AS builder
WORKDIR /app
COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile && pnpm run build
`,
    },
    (dir) => {
      const report = auditRepo(dir);
      const codes = new Set(report.findings.map((f) => f.code));
      assert.ok(codes.has("DOCKER_MISSING_COPY_LOCKFILE"));
      assert.ok(codes.has("DOCKER_PM_MISMATCH"));
      assert.equal(codes.has("NODE_ENGINE_VIOLATION"), false);
    }
  );
});

test("allows npm install -g pnpm and polyglot wildcard COPY without false positives", () => {
  withTempRepo(
    {
      "package.json": JSON.stringify({
        name: "clean-pnpm-app",
        packageManager: "pnpm@9.15.0",
        engines: { node: ">=22.18.0" },
        scripts: { build: "tsc", test: "node --test" },
      }),
      "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
      ".nvmrc": "22\n",
      Dockerfile: `FROM node:22.18.0-alpine
WORKDIR /app
COPY package.json package-lock.json* pnpm-lock.yaml* yarn.lock* ./
RUN npm install -g pnpm@9 && pnpm install --frozen-lockfile
RUN pnpm run build
`,
      ".github/workflows/ci.yml": `name: CI
on: [push]
jobs:
  test:
    runs-on: ubuntu-latest
    strategy:
      matrix:
        node-version: [22, 24]
    steps:
      - uses: actions/checkout@v4
      - uses: pnpm/action-setup@v4
      - uses: actions/setup-node@v4
        with:
          node-version: \${{ matrix.node-version }}
          cache: pnpm
      - run: pnpm install --frozen-lockfile
      - run: |
          pnpm test
          cd examples/demo && npm run start-demo
`,
    },
    (dir) => {
      const report = auditRepo(dir);
      assert.equal(report.status, "pass", JSON.stringify(report.findings, null, 2));
      assert.equal(report.counts.errors, 0);
    }
  );
});

test("catches CI PM mismatch, missing script, node pin conflict, and engine violation", () => {
  withTempRepo(
    {
      "package.json": JSON.stringify({
        name: "broken-ci",
        engines: { node: ">=22.0.0" },
        scripts: { test: "vitest run" },
      }),
      "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
      ".nvmrc": "22\n",
      Dockerfile: `FROM node:20.18.0-slim
RUN npm run lint
`,
      ".github/workflows/test.yml": `name: test
on: [push]
jobs:
  lint:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/setup-node@v4
        with:
          node-version: \${{ vars.NODE_VER }}
          cache: npm
      - run: npm run typecheck
`,
    },
    (dir) => {
      const report = auditRepo(dir);
      const codes = new Set(report.findings.map((f) => f.code));
      assert.ok(codes.has("NODE_ENGINE_VIOLATION"));
      assert.ok(codes.has("NODE_PIN_CONFLICT"));
      assert.ok(codes.has("CI_PM_MISMATCH"));
      assert.ok(codes.has("DOCKER_PM_MISMATCH"));
      assert.ok(codes.has("MISSING_SCRIPT"));
      assert.equal(report.counts.unresolved, 1);
    }
  );
});

test("CLI --json, --strict, --quiet, and exit codes behave deterministically", () => {
  withTempRepo(
    {
      "package.json": JSON.stringify({ name: "strict-check", scripts: {} }),
      "bun.lockb": "",
      ".nvmrc": "lts/*",
      ".github/workflows/ci.yml": `jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: oven-sh/setup-bun@v2
      - run: bun test
`,
    },
    (dir) => {
      const bin = path.resolve("bin/shimcheck.js");
      const rawJson = execFileSync(process.execPath, [bin, dir, "--json"], { encoding: "utf8" });
      const parsed = JSON.parse(rawJson);
      assert.equal(parsed.status, "pass");
      assert.equal(parsed.counts.unresolved, 1);

      assert.throws(() => {
        execFileSync(process.execPath, [bin, dir, "--strict", "--quiet"]);
      }, (err) => err.status === 1);
    }
  );
});

test("ignores cross-runtime setup-bun, scoped cache-dependency-path, and independent CI utility workflows", () => {
  withTempRepo(
    {
      "package.json": JSON.stringify({
        name: "cross-runtime-lib",
        packageManager: "pnpm@12.0.0",
        engines: { node: ">=18" },
        scripts: { test: "vitest" },
      }),
      "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
      ".github/workflows/ci.yml": `jobs:
  main:
    runs-on: ubuntu-latest
    steps:
      - uses: oven-sh/setup-bun@v2
      - uses: actions/setup-node@v4
        with:
          node-version: 20
      - run: pnpm install --frozen-lockfile && pnpm test
`,
      ".github/workflows/links.yml": `jobs:
  links:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/setup-node@v4
        with:
          node-version: 24
          cache: npm
          cache-dependency-path: .github/actions/links/package.json
`,
      ".github/workflows/legacy.yml": `jobs:
  legacy:
    strategy:
      matrix:
        node-version: [16, 17]
    steps:
      - uses: actions/setup-node@v4
        with:
          node-version: \${{ matrix.node-version }}
`,
    },
    (dir) => {
      const report = auditRepo(dir);
      assert.equal(report.status, "pass", JSON.stringify(report.findings, null, 2));
      assert.equal(report.counts.errors, 0);
      assert.equal(report.counts.warnings, 2);
      assert.ok(report.findings.every((f) => f.code === "NODE_MATRIX_ENGINE_MISMATCH"));
    }
  );
});
