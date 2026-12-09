import path from "node:path";
import { discoverRepoArtifacts } from "./discover.js";
import {
  parseComposeFile,
  parseDockerfile,
  parsePackageJson,
  parsePinFile,
  parseWorkflowYaml,
} from "./parsers.js";
import { intervalsOverlap, parseSemverRange } from "./semver.js";

function rel(root, absPath) {
  return absPath ? path.relative(root, absPath) || "." : "";
}

function dedupeFindings(findings) {
  const seen = new Set();
  const out = [];
  for (const f of findings) {
    const key = `${f.code}|${f.file}|${f.line ?? 0}|${f.message}`;
    if (!seen.has(key)) {
      seen.add(key);
      out.push(f);
    }
  }
  return out;
}

export function auditRepo(targetDir = ".") {
  const startMs = Date.now();
  const artifacts = discoverRepoArtifacts(targetDir);
  const root = artifacts.root;

  const pkg = artifacts.packageJson ? parsePackageJson(artifacts.packageJson) : null;
  const findings = [];
  const unresolved = [];

  if (pkg?.parseError) {
    findings.push({
      severity: "error",
      code: "PACKAGE_JSON_INVALID",
      file: rel(root, pkg.filePath),
      line: 1,
      message: `Invalid JSON in package.json: ${pkg.parseError}`,
    });
  }

  // Gather lockfiles & expected canonical package manager
  const lockfilePms = [...new Set(artifacts.lockfiles.map((l) => l.pm))];
  if (lockfilePms.length > 1) {
    findings.push({
      severity: "error",
      code: "LOCKFILE_MULTIPLE",
      file: artifacts.lockfiles.map((l) => l.file).join(", "),
      line: 1,
      message: `Multiple package-manager lockfiles committed in repo root (${artifacts.lockfiles.map((l) => `${l.file} [${l.pm}]`).join(", ")}).`,
    });
  }

  const lockedPm = lockfilePms.length === 1 ? lockfilePms[0] : null;
  const declaredPm = pkg?.pmName || null;

  if (declaredPm && lockedPm && declaredPm !== lockedPm) {
    findings.push({
      severity: "error",
      code: "PM_LOCKFILE_MISMATCH",
      file: "package.json",
      line: 1,
      message: `package.json packageManager ("${pkg.packageManager}") conflicts with committed lockfile (${artifacts.lockfiles[0].file} -> ${lockedPm}).`,
    });
  }

  // Canonical PM: prefer packageManager if present alongside matching lockfile (or alone), otherwise single lockfile
  const expectedPm = declaredPm || lockedPm;
  const expectedPmSource = declaredPm
    ? `package.json packageManager "${pkg.packageManager}"`
    : lockedPm
      ? `committed lockfile ${artifacts.lockfiles[0].file}`
      : null;

  const nodePins = [];
  for (const pf of artifacts.pinFiles) {
    for (const p of parsePinFile(pf.path, pf.name)) {
      nodePins.push({ ...p, scope: "local_or_docker" });
    }
  }

  const dockerResults = artifacts.dockerfiles.map(parseDockerfile);
  const composeResults = artifacts.composeFiles.map(parseComposeFile);
  const workflowResults = artifacts.workflows.map(parseWorkflowYaml);

  for (const dr of dockerResults) {
    for (const p of dr.pins) nodePins.push({ ...p, scope: "local_or_docker" });
  }
  for (const cr of composeResults) {
    for (const p of cr.pins) nodePins.push({ ...p, scope: "local_or_docker" });
  }
  for (const wr of workflowResults) {
    for (const p of wr.pins) nodePins.push({ ...p, scope: "ci" });
  }

  // Dockerfile COPY lockfile & RUN <pm> contracts
  const committedLockSet = new Set(artifacts.lockfiles.map((l) => l.file));
  for (const dr of dockerResults) {
    const fileRel = rel(root, dr.filePath);
    for (const c of dr.copiedLockfiles) {
      if (!c.optionalGlob && !committedLockSet.has(c.lockfile)) {
        findings.push({
          severity: "error",
          code: "DOCKER_MISSING_COPY_LOCKFILE",
          file: fileRel,
          line: c.line,
          message: `${fileRel}:${c.line} COPY ${c.raw} references ${c.lockfile} (${c.pm}), which does not exist in repo root${committedLockSet.size ? ` (found ${[...committedLockSet].join(", ")})` : ""}.`,
        });
      } else if (expectedPm && c.pm !== expectedPm) {
        findings.push({
          severity: "error",
          code: "DOCKER_PM_MISMATCH",
          file: fileRel,
          line: c.line,
          message: `${fileRel}:${c.line} copies ${c.lockfile} (${c.pm}), contradicting ${expectedPmSource}.`,
        });
      }
    }

    for (const usage of dr.pmUsages) {
      if (expectedPm && usage.pm !== expectedPm) {
        findings.push({
          severity: "error",
          code: "DOCKER_PM_MISMATCH",
          file: fileRel,
          line: usage.line,
          message: `${fileRel}:${usage.line} runs "${usage.command}" (${usage.pm}), contradicting ${expectedPmSource}.`,
        });
      }
    }

    if (pkg && !pkg.parseError) {
      for (const sc of dr.scriptCalls) {
        if (sc.script.includes("$") || sc.script.startsWith("-")) continue;
        if (!Object.prototype.hasOwnProperty.call(pkg.scripts, sc.script)) {
          findings.push({
            severity: "error",
            code: "MISSING_SCRIPT",
            file: fileRel,
            line: sc.line,
            message: `${fileRel}:${sc.line} calls "${sc.command}", but package.json scripts.${sc.script} is undefined.`,
          });
        }
      }
    }
  }

  // GitHub workflow PM & script contracts
  for (const wr of workflowResults) {
    const fileRel = rel(root, wr.filePath);
    for (const usage of wr.pmUsages) {
      if (expectedPm && usage.pm !== expectedPm) {
        findings.push({
          severity: "error",
          code: "CI_PM_MISMATCH",
          file: fileRel,
          line: usage.line,
          message: `${fileRel}:${usage.line} uses "${usage.command}" (${usage.pm}), contradicting ${expectedPmSource}.`,
        });
      }
    }

    if (pkg && !pkg.parseError) {
      for (const sc of wr.scriptCalls) {
        if (sc.script.includes("$") || sc.script.startsWith("-")) continue;
        if (!Object.prototype.hasOwnProperty.call(pkg.scripts, sc.script)) {
          findings.push({
            severity: "error",
            code: "MISSING_SCRIPT",
            file: fileRel,
            line: sc.line,
            message: `${fileRel}:${sc.line} calls "${sc.command}", but package.json scripts.${sc.script} is undefined.`,
          });
        }
      }
    }
  }

  // Node version checks: engines.node intersection & single-pin cross-file consistency
  const enginesRaw = pkg?.enginesNode || null;
  const enginesSpec = enginesRaw ? parseSemverRange(enginesRaw) : null;
  if (enginesRaw && enginesSpec?.kind === "unresolved") {
    unresolved.push({
      file: "package.json",
      line: 1,
      raw: enginesRaw,
      reason: enginesSpec.reason,
    });
  }

  const resolvedPins = [];
  for (const pin of nodePins) {
    const fileRel = rel(root, pin.file);
    if (pin.spec.kind === "unresolved") {
      unresolved.push({
        file: fileRel,
        line: pin.line,
        raw: pin.raw,
        reason: pin.spec.reason,
      });
      continue;
    }
    resolvedPins.push({ ...pin, fileRel });

    if (enginesSpec?.kind === "range") {
      if (!intervalsOverlap(pin.spec.intervals, enginesSpec.intervals)) {
        findings.push({
          severity: pin.isMatrix ? "warn" : "error",
          code: pin.isMatrix ? "NODE_MATRIX_ENGINE_MISMATCH" : "NODE_ENGINE_VIOLATION",
          file: fileRel,
          line: pin.line,
          message: `${fileRel}:${pin.line} pins Node "${pin.raw}", which does not satisfy package.json engines.node "${enginesRaw}".`,
        });
      }
    }
  }

  // Compare non-matrix single-version pins when at least one is a local/container contract pin
  const singlePins = resolvedPins.filter((p) => !p.isMatrix);
  for (let i = 0; i < singlePins.length; i += 1) {
    for (let j = i + 1; j < singlePins.length; j += 1) {
      const a = singlePins[i];
      const b = singlePins[j];
      if (a.fileRel === b.fileRel) continue;
      if (a.scope !== "local_or_docker" && b.scope !== "local_or_docker") continue;
      if (!intervalsOverlap(a.spec.intervals, b.spec.intervals)) {
        findings.push({
          severity: "error",
          code: "NODE_PIN_CONFLICT",
          file: `${a.fileRel} vs ${b.fileRel}`,
          line: b.line,
          message: `Node pin conflict: ${a.fileRel}:${a.line} ("${a.raw}") does not overlap ${b.fileRel}:${b.line} ("${b.raw}").`,
        });
      }
    }
  }

  const deduped = dedupeFindings(findings);
  const errors = deduped.filter((f) => f.severity === "error");
  const warnings = deduped.filter((f) => f.severity === "warn");

  return {
    tool: "shimcheck",
    version: "0.1.0",
    root,
    status: errors.length > 0 ? "fail" : "pass",
    elapsedMs: Date.now() - startMs,
    contract: {
      packageName: pkg?.name || null,
      enginesNode: enginesRaw,
      packageManager: pkg?.packageManager || null,
      lockfiles: artifacts.lockfiles.map((l) => ({ file: l.file, pm: l.pm })),
      pinFiles: artifacts.pinFiles.map((p) => rel(root, p.path)),
      dockerfiles: artifacts.dockerfiles.map((p) => rel(root, p)),
      composeFiles: artifacts.composeFiles.map((p) => rel(root, p)),
      workflows: artifacts.workflows.map((p) => rel(root, p)),
      nodePins: resolvedPins.map((p) => ({
        file: p.fileRel,
        line: p.line,
        raw: p.raw,
        isMatrix: p.isMatrix,
      })),
    },
    counts: {
      errors: errors.length,
      warnings: warnings.length,
      unresolved: unresolved.length,
    },
    findings: deduped,
    unresolved,
  };
}
