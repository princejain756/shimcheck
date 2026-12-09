import fs from "node:fs";
import path from "node:path";
import { LOCKFILE_TO_PM } from "./discover.js";
import { parseDockerNodeTag, parseNodePin } from "./semver.js";

function readLinesWithContinuation(filePath) {
  const text = fs.readFileSync(filePath, "utf8");
  const rawLines = text.split(/\r?\n/);
  const joined = [];
  let buf = "";
  let startLine = 1;

  for (let i = 0; i < rawLines.length; i += 1) {
    const line = rawLines[i];
    if (!buf) startLine = i + 1;
    const trimmedRight = line.replace(/[ \t]+$/, "");
    if (trimmedRight.endsWith("\\") && !trimmedRight.trimStart().startsWith("#")) {
      buf += trimmedRight.slice(0, -1) + " ";
    } else {
      buf += line;
      joined.push({ line: startLine, text: buf });
      buf = "";
    }
  }
  if (buf) {
    joined.push({ line: startLine, text: buf });
  }
  return joined;
}

export function parsePackageJson(filePath) {
  const rawText = fs.readFileSync(filePath, "utf8");
  let data;
  try {
    data = JSON.parse(rawText);
  } catch (err) {
    return { parseError: err.message, filePath };
  }

  const pkgMgrRaw = typeof data.packageManager === "string" ? data.packageManager.trim() : null;
  let pmName = null;
  let pmVersion = null;
  if (pkgMgrRaw) {
    const m = pkgMgrRaw.match(/^(npm|pnpm|yarn|bun)@([^\s+]+)(?:\+.*)?$/i);
    if (m) {
      pmName = m[1].toLowerCase();
      pmVersion = m[2];
    }
  }

  return {
    filePath,
    name: typeof data.name === "string" ? data.name : null,
    enginesNode: typeof data.engines?.node === "string" ? data.engines.node.trim() : null,
    packageManager: pkgMgrRaw,
    pmName,
    pmVersion,
    scripts: data.scripts && typeof data.scripts === "object" ? data.scripts : {},
    hasWorkspaces: Boolean(data.workspaces),
  };
}

export function parsePinFile(filePath, name) {
  const text = fs.readFileSync(filePath, "utf8");
  const lines = text.split(/\r?\n/);
  const pins = [];

  if (name === ".nvmrc" || name === ".node-version") {
    for (let i = 0; i < lines.length; i += 1) {
      const stripped = lines[i].replace(/#.*$/, "").trim();
      if (!stripped) continue;
      pins.push({
        source: name,
        file: filePath,
        line: i + 1,
        raw: stripped,
        spec: parseNodePin(stripped),
        isMatrix: false,
      });
      break;
    }
    return pins;
  }

  if (name === ".tool-versions") {
    for (let i = 0; i < lines.length; i += 1) {
      const stripped = lines[i].replace(/#.*$/, "").trim();
      if (!stripped) continue;
      const m = stripped.match(/^(?:nodejs|node)\s+([^\s]+)$/i);
      if (m) {
        pins.push({
          source: name,
          file: filePath,
          line: i + 1,
          raw: m[1],
          spec: parseNodePin(m[1]),
          isMatrix: false,
        });
      }
    }
    return pins;
  }

  if (name === "mise.toml" || name === ".mise.toml" || name === ".rtx.toml") {
    let inTools = false;
    for (let i = 0; i < lines.length; i += 1) {
      const stripped = lines[i].replace(/#.*$/, "").trim();
      if (!stripped) continue;
      const secMatch = stripped.match(/^\[([^\]]+)\]$/);
      if (secMatch) {
        inTools = secMatch[1].trim() === "tools";
        continue;
      }
      if (!inTools) continue;
      const kv = stripped.match(/^(?:node|nodejs)\s*=\s*(.+)$/i);
      if (kv) {
        let val = kv[1].trim();
        if (val.startsWith("[") && val.endsWith("]")) {
          const items = val
            .slice(1, -1)
            .split(",")
            .map((s) => s.trim().replace(/^["']|["']$/g, ""))
            .filter(Boolean);
          for (const item of items) {
            pins.push({
              source: name,
              file: filePath,
              line: i + 1,
              raw: item,
              spec: parseNodePin(item),
              isMatrix: items.length > 1,
            });
          }
        } else {
          val = val.replace(/^["']|["']$/g, "");
          pins.push({
            source: name,
            file: filePath,
            line: i + 1,
            raw: val,
            spec: parseNodePin(val),
            isMatrix: false,
          });
        }
      }
    }
  }

  return pins;
}

function stripQuotes(s) {
  const t = String(s || "").trim();
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
    return t.slice(1, -1);
  }
  return t;
}

function splitShellSegments(commandText) {
  const segments = [];
  const rawLines = String(commandText || "").split(/\r?\n/);
  for (const rawLine of rawLines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    // Split chained commands outside quotes conservatively
    let cur = "";
    let quote = null;
    for (let i = 0; i < trimmed.length; i += 1) {
      const ch = trimmed[i];
      if (quote) {
        cur += ch;
        if (ch === quote && trimmed[i - 1] !== "\\") quote = null;
        continue;
      }
      if (ch === "'" || ch === '"') {
        quote = ch;
        cur += ch;
        continue;
      }
      if (ch === "#") break;
      const two = trimmed.slice(i, i + 2);
      if (two === "&&" || two === "||") {
        if (cur.trim()) segments.push(cur.trim());
        cur = "";
        i += 1;
        continue;
      }
      if (ch === ";" || ch === "|") {
        if (cur.trim()) segments.push(cur.trim());
        cur = "";
        continue;
      }
      cur += ch;
    }
    if (cur.trim()) segments.push(cur.trim());
  }
  return segments;
}

function hasScopedDirFlag(tokens) {
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (
      tok === "--prefix" ||
      tok === "-C" ||
      tok === "--cwd" ||
      tok === "--dir" ||
      tok.startsWith("--prefix=") ||
      tok.startsWith("--cwd=") ||
      tok.startsWith("--dir=")
    ) {
      return true;
    }
  }
  return false;
}

function hasWorkspaceFilterFlag(tokens) {
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (
      tok === "--filter" ||
      tok === "-F" ||
      tok === "--workspace" ||
      tok === "--workspaces" ||
      tok.startsWith("--filter=") ||
      tok.startsWith("--workspace=")
    ) {
      return true;
    }
  }
  return false;
}

export function extractShellSignals(rawCmd, baseLine = 1, file = "", initialSubdir = false) {
  const pmUsages = [];
  const scriptCalls = [];
  const segments = splitShellSegments(rawCmd);
  let inSubdir = Boolean(initialSubdir);

  for (const seg of segments) {
    // Strip leading wrappers like `!`, `time`, `FOO=bar`
    let tokens = seg.split(/\s+/).filter(Boolean);
    while (tokens.length > 0 && (tokens[0] === "!" || tokens[0] === "if" || tokens[0] === "then" || tokens[0] === "else" || tokens[0] === "time" || /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[0]))) {
      tokens.shift();
    }
    if (tokens.length === 0) continue;

    // Strip leading `corepack` wrapper when invoking PMs: `corepack pnpm install` -> `pnpm install`
    if (tokens[0] === "corepack") {
      if (["npm", "pnpm", "yarn"].includes(tokens[1])) {
        tokens = tokens.slice(1);
      } else {
        continue;
      }
    }

    const bin = tokens[0];
    if (bin === "cd" || bin === "pushd") {
      const target = stripQuotes(tokens[1] || "");
      if (target === ".." || target === "-") {
        inSubdir = false;
      } else if (target && target !== "." && !target.startsWith("/app") && !target.startsWith("/usr/src")) {
        inSubdir = true;
      }
      continue;
    }
    if (bin === "popd") {
      inSubdir = false;
      continue;
    }

    if (!["npm", "pnpm", "yarn", "bun"].includes(bin)) continue;
    if (inSubdir || hasScopedDirFlag(tokens)) continue;
    const isWorkspaceFiltered = hasWorkspaceFilterFlag(tokens);

    const rest = tokens.slice(1);
    const nonFlagArgs = rest.filter((t) => !t.startsWith("-"));
    const flags = rest.filter((t) => t.startsWith("-"));

    // Skip global tool installs (e.g., `npm install -g pnpm`, `pnpm add -g turbo`, `npm i -g corepack`)
    const isGlobal = flags.includes("-g") || flags.includes("--global") || nonFlagArgs[0] === "global" || nonFlagArgs[0] === "dlx" || nonFlagArgs[0] === "exec" || nonFlagArgs[0] === "create";
    if (isGlobal) continue;

    const sub = nonFlagArgs[0] || "";

    if (bin === "npm") {
      if (sub === "ci" || sub === "install" || sub === "i") {
        // Skip --filter/--workspace scoped installs or installing a specific external pkg
        if (sub === "ci" || nonFlagArgs.length === 1) {
          pmUsages.push({ pm: "npm", command: `${bin} ${sub}`, line: baseLine, file });
        }
      } else if (sub === "run" && nonFlagArgs[1]) {
        pmUsages.push({ pm: "npm", command: `npm run ${nonFlagArgs[1]}`, line: baseLine, file });
        if (!isWorkspaceFiltered) {
          scriptCalls.push({ pm: "npm", script: nonFlagArgs[1], command: `npm run ${nonFlagArgs[1]}`, line: baseLine, file });
        }
      } else if (sub === "test" || sub === "t") {
        pmUsages.push({ pm: "npm", command: `npm ${sub}`, line: baseLine, file });
        if (!isWorkspaceFiltered) {
          scriptCalls.push({ pm: "npm", script: "test", command: `npm ${sub}`, line: baseLine, file });
        }
      } else if (sub === "start") {
        pmUsages.push({ pm: "npm", command: "npm start", line: baseLine, file });
      }
      continue;
    }

    if (bin === "pnpm") {
      if (sub === "install" || sub === "i") {
        if (nonFlagArgs.length === 1) {
          pmUsages.push({ pm: "pnpm", command: `pnpm ${sub}`, line: baseLine, file });
        }
      } else if (sub === "run" && nonFlagArgs[1]) {
        pmUsages.push({ pm: "pnpm", command: `pnpm run ${nonFlagArgs[1]}`, line: baseLine, file });
        if (!isWorkspaceFiltered) {
          scriptCalls.push({ pm: "pnpm", script: nonFlagArgs[1], command: `pnpm run ${nonFlagArgs[1]}`, line: baseLine, file });
        }
      } else if (sub === "test") {
        pmUsages.push({ pm: "pnpm", command: "pnpm test", line: baseLine, file });
        if (!isWorkspaceFiltered) {
          scriptCalls.push({ pm: "pnpm", script: "test", command: "pnpm test", line: baseLine, file });
        }
      } else if (sub === "build" || sub === "lint" || sub === "start") {
        pmUsages.push({ pm: "pnpm", command: `pnpm ${sub}`, line: baseLine, file });
      }
      continue;
    }

    if (bin === "yarn") {
      if (sub === "" || sub === "install" || flags.includes("--frozen-lockfile") || flags.includes("--immutable")) {
        pmUsages.push({ pm: "yarn", command: sub ? `yarn ${sub}` : "yarn", line: baseLine, file });
      } else if (sub === "run" && nonFlagArgs[1]) {
        pmUsages.push({ pm: "yarn", command: `yarn run ${nonFlagArgs[1]}`, line: baseLine, file });
        if (!isWorkspaceFiltered) {
          scriptCalls.push({ pm: "yarn", script: nonFlagArgs[1], command: `yarn run ${nonFlagArgs[1]}`, line: baseLine, file });
        }
      } else if (sub === "test") {
        pmUsages.push({ pm: "yarn", command: "yarn test", line: baseLine, file });
      }
      continue;
    }

    if (bin === "bun") {
      if (sub === "install" || sub === "i") {
        if (nonFlagArgs.length === 1) {
          pmUsages.push({ pm: "bun", command: `bun ${sub}`, line: baseLine, file });
        }
      } else if (sub === "run" && nonFlagArgs[1]) {
        const target = nonFlagArgs[1];
        pmUsages.push({ pm: "bun", command: `bun run ${target}`, line: baseLine, file });
        if (!isWorkspaceFiltered && !/\.(?:js|ts|jsx|tsx|mjs|cjs|mts|cts|sh)$/i.test(target)) {
          scriptCalls.push({ pm: "bun", script: target, command: `bun run ${target}`, line: baseLine, file });
        }
      } else if (sub === "test") {
        // bun test runs Bun's native test runtime, not package-manager resolution
      }
    }
  }

  return { pmUsages, scriptCalls };
}

export function parseDockerfile(filePath) {
  const lines = readLinesWithContinuation(filePath);
  const args = new Map();
  const pins = [];
  const copiedLockfiles = [];
  const pmUsages = [];
  const scriptCalls = [];
  const subAppIndicator = filePath.split(path.sep).slice(-2, -1)[0];
  let stageUsesSubdir = false;

  for (const { line, text } of lines) {
    const trimmed = text.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;

    const argMatch = trimmed.match(/^ARG\s+([A-Za-z_][A-Za-z0-9_]*)(?:=(.*))?$/i);
    if (argMatch) {
      if (argMatch[2] !== undefined) {
        args.set(argMatch[1], stripQuotes(argMatch[2]));
      }
      continue;
    }

    const fromMatch = trimmed.match(/^FROM\s+(?:--platform=[^\s]+\s+)?([^\s]+)(?:\s+AS\s+[^\s]+)?$/i);
    if (fromMatch) {
      stageUsesSubdir = false;
      let image = fromMatch[1];
      image = image.replace(/\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?/g, (full, varName) =>
        args.has(varName) ? args.get(varName) : full
      );
      const nodeImgMatch = image.match(
        /^(?:(?:docker\.io|public\.ecr\.aws\/docker)\/library\/|cgr\.dev\/chainguard\/)?node:(.+)$/i
      );
      if (nodeImgMatch) {
        const rawTag = nodeImgMatch[1];
        pins.push({
          source: path.basename(filePath),
          file: filePath,
          line,
          raw: `node:${rawTag}`,
          spec: parseDockerNodeTag(rawTag),
          isMatrix: false,
        });
      } else if (/^(?:oven\/)?bun:(.+)$/i.test(image)) {
        // Record oven/bun base image as bun awareness only when paired with COPY/RUN; no fake node pin
      }
      continue;
    }

    const workdirMatch = trimmed.match(/^WORKDIR\s+(.+)$/i);
    if (workdirMatch) {
      const wd = stripQuotes(workdirMatch[1]);
      if (/(?:^|\/)(?:apps|packages|services|frontend|backend|client|server)\//i.test(wd)) {
        stageUsesSubdir = true;
      }
      continue;
    }

    const copyMatch = trimmed.match(/^(?:COPY|ADD)\s+(.+)$/i);
    if (copyMatch) {
      const tokens = copyMatch[1].split(/\s+/).filter(Boolean);
      const flags = [];
      const paths = [];
      for (const tok of tokens) {
        if (tok.startsWith("--")) flags.push(tok);
        else paths.push(tok);
      }
      if (flags.some((f) => f.startsWith("--from="))) continue;
      if (paths.length < 2) continue;
      const sources = paths.slice(0, -1).map(stripQuotes);
      if (sources.some((s) => s.includes("/") && !s.startsWith("./") && !s.startsWith("/"))) {
        stageUsesSubdir = true;
        continue;
      }
      const normalizedSources = sources.map((s) => s.replace(/^\.\//, ""));
      const matchedLocks = [];
      for (const src of normalizedSources) {
        for (const [lockName, pm] of Object.entries(LOCKFILE_TO_PM)) {
          if (src === lockName || src === `${lockName}*`) {
            matchedLocks.push({
              lockfile: lockName,
              pm,
              optionalGlob: src.endsWith("*"),
              raw: src,
              line,
              file: filePath,
            });
          }
        }
      }
      // If a single COPY uses wildcard globs for 2+ distinct lockfiles, treat as intentionally polyglot
      const distinctWildcardPms = new Set(matchedLocks.filter((m) => m.optionalGlob).map((m) => m.pm));
      if (distinctWildcardPms.size <= 1) {
        for (const entry of matchedLocks) {
          copiedLockfiles.push(entry);
        }
      }
      continue;
    }

    const runMatch = trimmed.match(/^RUN\s+(.+)$/i);
    if (runMatch) {
      let body = runMatch[1].trim();
      while (body.startsWith("--")) {
        const idx = body.search(/\s/);
        if (idx === -1) break;
        body = body.slice(idx).trim();
      }
      if (body.startsWith("[")) {
        try {
          const arr = JSON.parse(body);
          if (Array.isArray(arr)) body = arr.join(" ");
        } catch {
          // fall through as raw shell
        }
      }
      const sig = extractShellSignals(body, line, filePath, stageUsesSubdir || subAppIndicator === "apps");
      pmUsages.push(...sig.pmUsages);
      scriptCalls.push(...sig.scriptCalls);
    }
  }

  return { filePath, pins, copiedLockfiles, pmUsages, scriptCalls };
}

export function parseComposeFile(filePath) {
  const lines = fs.readFileSync(filePath, "utf8").split(/\r?\n/);
  const pins = [];
  for (let i = 0; i < lines.length; i += 1) {
    const lineText = lines[i].replace(/#.*$/, "");
    const m = lineText.match(/^\s*image:\s*["']?(?:docker\.io\/library\/)?node:([^\s"']+)["']?/i);
    if (m) {
      pins.push({
        source: path.basename(filePath),
        file: filePath,
        line: i + 1,
        raw: `node:${m[1]}`,
        spec: parseDockerNodeTag(m[1]),
        isMatrix: false,
      });
    }
  }
  return { filePath, pins };
}

function parseInlineYamlList(val) {
  const trimmed = val.trim();
  if (!trimmed.startsWith("[") || !trimmed.endsWith("]")) return null;
  const inner = trimmed.slice(1, -1).trim();
  if (!inner) return [];
  return inner.split(",").map((item) => stripQuotes(item.trim())).filter(Boolean);
}

function stripYamlInlineComment(s) {
  let quote = null;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (quote) {
      if (ch === quote && s[i - 1] !== "\\") quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') quote = ch;
    else if (ch === "#" && (i === 0 || /\s/.test(s[i - 1]))) {
      return s.slice(0, i).trimEnd();
    }
  }
  return s.trimEnd();
}

export function parseWorkflowYaml(filePath) {
  const rawLines = fs.readFileSync(filePath, "utf8").split(/\r?\n/);
  const pins = [];
  const pmUsages = [];
  const scriptCalls = [];

  let inJobs = false;
  let jobsIndent = -1;
  let currentJob = null;

  function makeJob(name) {
    return {
      name,
      indent: -1,
      defaultWorkingDir: null,
      matrixNodeLists: {},
      steps: [],
    };
  }

  const jobs = [];
  let inMatrix = false;
  let matrixIndent = -1;
  let activeMatrixKey = null;
  let activeMatrixKeyIndent = -1;
  let inDefaultsRun = false;
  let defaultsRunIndent = -1;
  let inSteps = false;
  let stepsIndent = -1;
  let currentStep = null;
  let inWith = false;
  let withIndent = -1;
  let activeWithListKey = null;
  let activeWithListIndent = -1;
  let blockScalar = null; // { targetObj, key, baseIndent, lines }

  for (let i = 0; i < rawLines.length; i += 1) {
    const raw = rawLines[i];
    const lineNo = i + 1;
    const indent = raw.match(/^ */)[0].length;
    const strippedWhole = raw.trim();

    if (blockScalar) {
      if (strippedWhole === "" || indent > blockScalar.baseIndent) {
        blockScalar.lines.push(raw.slice(Math.min(raw.length, blockScalar.baseIndent + 1)));
        continue;
      } else {
        blockScalar.targetObj[blockScalar.key] = blockScalar.lines.join("\n");
        blockScalar = null;
      }
    }

    if (!strippedWhole || strippedWhole.startsWith("#")) continue;
    const cleanLine = stripYamlInlineComment(raw);
    const cleanTrim = cleanLine.trim();
    if (!cleanTrim) continue;

    // Detect `jobs:` section
    if (!inJobs) {
      if (indent === 0 && /^jobs:\s*$/.test(cleanTrim)) {
        inJobs = true;
        jobsIndent = 0;
      }
      continue;
    }

    // Left `jobs:` top-level section
    if (indent <= jobsIndent && !cleanTrim.startsWith("-")) {
      inJobs = false;
      continue;
    }

    // Detect new job under `jobs:` (first key after `jobs:` or same indent)
    const jobHeader = cleanTrim.match(/^([A-Za-z0-9_-]+):\s*$/);
    if (
      jobHeader &&
      (currentJob === null || indent === currentJob.indent) &&
      !cleanTrim.startsWith("-") &&
      !["steps", "strategy", "matrix", "defaults", "run", "with", "env", "needs", "outputs", "permissions", "services", "container"].includes(jobHeader[1])
    ) {
      currentJob = makeJob(jobHeader[1]);
      currentJob.indent = indent;
      jobs.push(currentJob);
      inMatrix = false;
      inDefaultsRun = false;
      inSteps = false;
      currentStep = null;
      inWith = false;
      activeMatrixKey = null;
      activeWithListKey = null;
      continue;
    }

    if (!currentJob) continue;

    // Close sections when dedented
    if (inWith && indent <= withIndent && !cleanTrim.startsWith("-")) {
      inWith = false;
      activeWithListKey = null;
    }
    if (inSteps && indent <= stepsIndent && !cleanTrim.startsWith("-")) {
      inSteps = false;
      currentStep = null;
    }
    if (inMatrix && indent <= matrixIndent && !cleanTrim.startsWith("-")) {
      inMatrix = false;
      activeMatrixKey = null;
    }
    if (inDefaultsRun && indent <= defaultsRunIndent) {
      inDefaultsRun = false;
    }

    // Track `defaults.run.working-directory`
    if (/^defaults:\s*$/.test(cleanTrim)) {
      inDefaultsRun = false;
      continue;
    }
    if (!inSteps && /^run:\s*$/.test(cleanTrim)) {
      inDefaultsRun = true;
      defaultsRunIndent = indent;
      continue;
    }
    if (inDefaultsRun) {
      const wdMatch = cleanTrim.match(/^working-directory:\s*(.+)$/);
      if (wdMatch) {
        currentJob.defaultWorkingDir = stripQuotes(wdMatch[1]);
      }
      continue;
    }

    // Track `container: node:<tag>` or `container.image`
    const containerInline = cleanTrim.match(/^container:\s*(?:docker\.io\/library\/)?node:([^\s"']+)/i);
    if (containerInline) {
      pins.push({
        source: path.basename(filePath),
        file: filePath,
        line: lineNo,
        raw: `node:${containerInline[1]}`,
        spec: parseDockerNodeTag(containerInline[1]),
        isMatrix: false,
      });
      continue;
    }

    // Track `strategy.matrix`
    if (/^matrix:\s*$/.test(cleanTrim)) {
      inMatrix = true;
      matrixIndent = indent;
      activeMatrixKey = null;
      continue;
    }
    if (inMatrix) {
      if (activeMatrixKey && cleanTrim.startsWith("- ") && indent >= activeMatrixKeyIndent) {
        const val = stripQuotes(cleanTrim.slice(2).trim());
        currentJob.matrixNodeLists[activeMatrixKey].push(val);
        continue;
      }
      const mKeyMatch = cleanTrim.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
      if (mKeyMatch) {
        const k = mKeyMatch[1];
        const v = mKeyMatch[2].trim();
        if (["node", "node-version", "node_version", "nodeVersion"].includes(k)) {
          activeMatrixKey = k;
          activeMatrixKeyIndent = indent;
          currentJob.matrixNodeLists[k] = [];
          const list = parseInlineYamlList(v);
          if (list) {
            currentJob.matrixNodeLists[k] = list;
            activeMatrixKey = null;
          } else if (v) {
            currentJob.matrixNodeLists[k] = [stripQuotes(v)];
            activeMatrixKey = null;
          }
        } else {
          activeMatrixKey = null;
        }
      }
      continue;
    }

    // Track `steps:`
    if (/^steps:\s*$/.test(cleanTrim)) {
      inSteps = true;
      stepsIndent = indent;
      currentStep = null;
      inWith = false;
      continue;
    }

    if (inSteps) {
      // New step item `- ...`
      if (cleanTrim.startsWith("- ") && (currentStep === null || indent <= currentStep.indent)) {
        currentStep = {
          indent,
          line: lineNo,
          uses: null,
          workingDirectory: null,
          with: {},
          run: null,
          runLine: lineNo,
        };
        currentJob.steps.push(currentStep);
        inWith = false;
        activeWithListKey = null;

        const afterDash = cleanTrim.slice(2).trim();
        const kv = afterDash.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
        if (kv) {
          const [, k, v] = kv;
          if (k === "uses") currentStep.uses = stripQuotes(v);
          else if (k === "working-directory") currentStep.workingDirectory = stripQuotes(v);
          else if (k === "run") {
            if (/^[|>][+-]?$/.test(v)) {
              blockScalar = { targetObj: currentStep, key: "run", baseIndent: indent + 1, lines: [] };
              currentStep.runLine = lineNo + 1;
            } else {
              currentStep.run = stripQuotes(v);
              currentStep.runLine = lineNo;
            }
          }
        }
        continue;
      }

      if (!currentStep) continue;

      if (inWith) {
        if (activeWithListKey && cleanTrim.startsWith("- ") && indent >= activeWithListIndent) {
          currentStep.with[activeWithListKey].push(stripQuotes(cleanTrim.slice(2).trim()));
          continue;
        }
        const wkv = cleanTrim.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
        if (wkv) {
          const [, wk, wv] = wkv;
          if (wv === "") {
            currentStep.with[wk] = [];
            activeWithListKey = wk;
            activeWithListIndent = indent;
          } else {
            activeWithListKey = null;
            const list = parseInlineYamlList(wv);
            currentStep.with[wk] = list ?? stripQuotes(wv);
          }
        }
        continue;
      }

      const skv = cleanTrim.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
      if (skv) {
        const [, sk, sv] = skv;
        if (sk === "uses") currentStep.uses = stripQuotes(sv);
        else if (sk === "working-directory") currentStep.workingDirectory = stripQuotes(sv);
        else if (sk === "with" && sv === "") {
          inWith = true;
          withIndent = indent;
          activeWithListKey = null;
        } else if (sk === "run") {
          if (/^[|>][+-]?$/.test(sv)) {
            blockScalar = { targetObj: currentStep, key: "run", baseIndent: indent, lines: [] };
            currentStep.runLine = lineNo + 1;
          } else {
            currentStep.run = stripQuotes(sv);
            currentStep.runLine = lineNo;
          }
        }
      }
    }
  }

  if (blockScalar) {
    blockScalar.targetObj[blockScalar.key] = blockScalar.lines.join("\n");
  }

  // Interpret extracted jobs + steps
  for (const job of jobs) {
    for (const step of job.steps) {
      const wd = step.workingDirectory || job.defaultWorkingDir;
      const inSubdir = Boolean(wd && wd !== "." && wd !== "./");

      if (step.uses && /actions\/setup-node@/i.test(step.uses)) {
        const nv = step.with["node-version"];
        if (nv !== undefined) {
          const rawVals = Array.isArray(nv) ? nv : [nv];
          for (const rawVal of rawVals) {
            const exprMatch = String(rawVal).match(/^\$\{\{\s*matrix\.([A-Za-z0-9_-]+)\s*\}\}$/);
            if (exprMatch && job.matrixNodeLists[exprMatch[1]]?.length) {
              const matList = job.matrixNodeLists[exprMatch[1]];
              for (const mv of matList) {
                pins.push({
                  source: path.basename(filePath),
                  file: filePath,
                  line: step.line,
                  raw: `${mv} (matrix.${exprMatch[1]})`,
                  spec: parseNodePin(mv),
                  isMatrix: matList.length > 1,
                });
              }
            } else {
              pins.push({
                source: path.basename(filePath),
                file: filePath,
                line: step.line,
                raw: String(rawVal),
                spec: parseNodePin(String(rawVal)),
                isMatrix: rawVals.length > 1,
              });
            }
          }
        }
        const cachePm = step.with.cache;
        const cacheDepPath = String(step.with["cache-dependency-path"] || "").trim();
        const cacheTargetsRoot =
          !cacheDepPath ||
          [".", "./", "package-lock.json", "npm-shrinkwrap.json", "pnpm-lock.yaml", "yarn.lock"].includes(cacheDepPath);
        if (
          !inSubdir &&
          cacheTargetsRoot &&
          typeof cachePm === "string" &&
          ["npm", "pnpm", "yarn"].includes(cachePm.toLowerCase())
        ) {
          pmUsages.push({
            pm: cachePm.toLowerCase(),
            command: `setup-node cache: ${cachePm}`,
            line: step.line,
            file: filePath,
          });
        }
      } else if (step.uses && /pnpm\/action-setup@/i.test(step.uses) && !inSubdir) {
        pmUsages.push({
          pm: "pnpm",
          command: "pnpm/action-setup",
          line: step.line,
          file: filePath,
        });
      }

      if (step.run && !inSubdir) {
        const sig = extractShellSignals(step.run, step.runLine, filePath, false);
        pmUsages.push(...sig.pmUsages);
        scriptCalls.push(...sig.scriptCalls);
      }
    }
  }

  return { filePath, pins, pmUsages, scriptCalls };
}
