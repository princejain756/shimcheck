const LTS_CODENAMES = {
  argon: 4,
  boron: 6,
  carbon: 8,
  dubnium: 10,
  erbium: 12,
  fermium: 14,
  gallium: 16,
  hydrogen: 18,
  iron: 20,
  jod: 22,
  krypton: 24,
  lithium: 26,
};

function encodeVersion(major, minor = 0, patch = 0) {
  return major * 1e10 + minor * 1e5 + patch;
}

function fullInterval() {
  return { min: 0, minInc: true, max: Infinity, maxInc: false };
}

function emptyInterval() {
  return null;
}

function intersectIntervals(a, b) {
  if (!a || !b) return null;
  let min;
  let minInc;
  if (a.min > b.min) {
    min = a.min;
    minInc = a.minInc;
  } else if (b.min > a.min) {
    min = b.min;
    minInc = b.minInc;
  } else {
    min = a.min;
    minInc = a.minInc && b.minInc;
  }

  let max;
  let maxInc;
  if (a.max < b.max) {
    max = a.max;
    maxInc = a.maxInc;
  } else if (b.max < a.max) {
    max = b.max;
    maxInc = b.maxInc;
  } else {
    max = a.max;
    maxInc = a.maxInc && b.maxInc;
  }

  if (min > max) return null;
  if (min === max && !(minInc && maxInc)) return null;
  return { min, minInc, max, maxInc };
}

export function intervalsOverlap(rangesA, rangesB) {
  if (!rangesA?.length || !rangesB?.length) return false;
  for (const a of rangesA) {
    for (const b of rangesB) {
      if (intersectIntervals(a, b) !== null) return true;
    }
  }
  return false;
}

function parsePartialTuple(token) {
  const cleaned = String(token || "")
    .trim()
    .replace(/^v/i, "")
    .split(/[+-]/)[0];
  if (!cleaned) return null;
  if (cleaned === "*" || cleaned.toLowerCase() === "x") {
    return { major: null, minor: null, patch: null };
  }
  const parts = cleaned.split(".");
  if (parts.length > 3) return null;
  const nums = [];
  for (const part of parts) {
    if (part === "*" || part.toLowerCase() === "x") {
      nums.push(null);
    } else if (/^\d+$/.test(part)) {
      nums.push(Number(part));
    } else {
      return null;
    }
  }
  return {
    major: nums[0] ?? null,
    minor: nums.length > 1 ? nums[1] : null,
    patch: nums.length > 2 ? nums[2] : null,
  };
}

function comparatorToInterval(op, verStr) {
  const t = parsePartialTuple(verStr);
  if (!t) return undefined;

  // Wildcard at major position
  if (t.major === null) {
    if (op === "<" || op === ">") return emptyInterval();
    return fullInterval();
  }

  const M = t.major;
  const m = t.minor;
  const p = t.patch;

  if (op === "" || op === "=") {
    if (m === null) {
      return { min: encodeVersion(M, 0, 0), minInc: true, max: encodeVersion(M + 1, 0, 0), maxInc: false };
    }
    if (p === null) {
      return { min: encodeVersion(M, m, 0), minInc: true, max: encodeVersion(M, m + 1, 0), maxInc: false };
    }
    const v = encodeVersion(M, m, p);
    return { min: v, minInc: true, max: v, maxInc: true };
  }

  if (op === ">=") {
    return {
      min: encodeVersion(M, m ?? 0, p ?? 0),
      minInc: true,
      max: Infinity,
      maxInc: false,
    };
  }

  if (op === ">") {
    if (m === null) {
      return { min: encodeVersion(M + 1, 0, 0), minInc: true, max: Infinity, maxInc: false };
    }
    if (p === null) {
      return { min: encodeVersion(M, m + 1, 0), minInc: true, max: Infinity, maxInc: false };
    }
    return { min: encodeVersion(M, m, p), minInc: false, max: Infinity, maxInc: false };
  }

  if (op === "<") {
    return {
      min: 0,
      minInc: true,
      max: encodeVersion(M, m ?? 0, p ?? 0),
      maxInc: false,
    };
  }

  if (op === "<=") {
    if (m === null) {
      return { min: 0, minInc: true, max: encodeVersion(M + 1, 0, 0), maxInc: false };
    }
    if (p === null) {
      return { min: 0, minInc: true, max: encodeVersion(M, m + 1, 0), maxInc: false };
    }
    return { min: 0, minInc: true, max: encodeVersion(M, m, p), maxInc: true };
  }

  if (op === "~") {
    if (m === null) {
      return { min: encodeVersion(M, 0, 0), minInc: true, max: encodeVersion(M + 1, 0, 0), maxInc: false };
    }
    return {
      min: encodeVersion(M, m, p ?? 0),
      minInc: true,
      max: encodeVersion(M, m + 1, 0),
      maxInc: false,
    };
  }

  if (op === "^") {
    const min = encodeVersion(M, m ?? 0, p ?? 0);
    let max;
    if (M > 0 || m === null) {
      max = encodeVersion(M + 1, 0, 0);
    } else if (m > 0 || p === null) {
      max = encodeVersion(0, m + 1, 0);
    } else {
      max = encodeVersion(0, 0, p + 1);
    }
    return { min, minInc: true, max, maxInc: false };
  }

  return undefined;
}

export function parseSemverRange(raw) {
  if (typeof raw !== "string") return { kind: "unresolved", reason: "non_string", raw: String(raw ?? "") };
  const trimmed = raw.trim();
  if (!trimmed) return { kind: "unresolved", reason: "empty", raw };
  if (trimmed.includes("${{") || trimmed.includes("$")) {
    return { kind: "unresolved", reason: "template_expr", raw: trimmed };
  }

  const orClauses = trimmed.split("||");
  const intervals = [];

  for (const clauseRaw of orClauses) {
    let clause = clauseRaw.trim();
    if (!clause) continue;

    // Normalize spaces around comparator operators: ">= 20.0.0" -> ">=20.0.0"
    clause = clause.replace(/(<=|>=|<|>|=|~|\^)\s+/g, "$1");

    // Hyphen range: "18.0.0 - 22.1.0" or "20 - 22"
    const hyphenMatch = clause.match(/^([^\s]+)\s+-\s+([^\s]+)$/);
    if (hyphenMatch) {
      const lo = comparatorToInterval(">=", hyphenMatch[1]);
      const hi = comparatorToInterval("<=", hyphenMatch[2]);
      if (lo === undefined || hi === undefined) {
        return { kind: "unresolved", reason: "unparsed_hyphen_range", raw: trimmed };
      }
      const merged = intersectIntervals(lo, hi);
      if (merged) intervals.push(merged);
      continue;
    }

    const tokens = clause.split(/\s+/);
    let current = fullInterval();
    for (const tok of tokens) {
      const m = tok.match(/^(<=|>=|<|>|=|~|\^)?(.+)$/);
      if (!m) {
        return { kind: "unresolved", reason: "unparsed_token", raw: trimmed };
      }
      const op = m[1] || "";
      const ver = m[2];
      const iv = comparatorToInterval(op, ver);
      if (iv === undefined) {
        return { kind: "unresolved", reason: "unparsed_comparator", raw: trimmed };
      }
      current = intersectIntervals(current, iv);
      if (!current) break;
    }
    if (current) intervals.push(current);
  }

  if (intervals.length === 0) {
    return { kind: "unresolved", reason: "empty_range", raw: trimmed };
  }
  return { kind: "range", raw: trimmed, intervals };
}

export function parseNodePin(raw) {
  if (typeof raw !== "string" && typeof raw !== "number") {
    return { kind: "unresolved", reason: "non_string", raw: String(raw ?? "") };
  }
  const trimmed = String(raw).trim().replace(/^["']|["']$/g, "");
  if (!trimmed) return { kind: "unresolved", reason: "empty", raw: trimmed };
  if (trimmed.includes("${{") || /\$[A-Za-z_{]/.test(trimmed)) {
    return { kind: "unresolved", reason: "template_expr", raw: trimmed };
  }

  const lower = trimmed.toLowerCase();
  if (
    lower === "node" ||
    lower === "stable" ||
    lower === "current" ||
    lower === "latest" ||
    lower === "system" ||
    lower === "default" ||
    lower === "lts" ||
    lower === "lts/*" ||
    /^lts\/-\d+$/.test(lower)
  ) {
    return { kind: "unresolved", reason: "symbolic_alias", raw: trimmed };
  }

  if (lower.startsWith("lts/")) {
    const codename = lower.slice(4).trim();
    if (LTS_CODENAMES[codename] !== undefined) {
      const major = LTS_CODENAMES[codename];
      return {
        kind: "range",
        raw: trimmed,
        intervals: [comparatorToInterval("", String(major))],
      };
    }
    return { kind: "unresolved", reason: "symbolic_alias", raw: trimmed };
  }

  // Docker tag style: 22-alpine3.20, 20.18.1-bookworm-slim, 22@sha256:...
  const dockerCleaned = trimmed.split("@")[0];
  const leadingVersion = dockerCleaned.match(/^v?(\d+(?:\.(?:\d+|x|\*)){0,2})(?:-[a-z0-9._-]+)?$/i);
  if (leadingVersion) {
    return parseSemverRange(leadingVersion[1]);
  }

  // Might itself be a range like ">=20" or "20.x" in CI setup-node
  return parseSemverRange(trimmed);
}

export function parseDockerNodeTag(tag) {
  if (!tag) return { kind: "unresolved", reason: "empty_tag", raw: "" };
  const raw = String(tag).trim();
  const base = raw.split("@")[0];
  if (!base || /^(latest|lts|current|alpine|slim|bookworm|bullseye|buster|jammy|noble)(?:-|$)/i.test(base)) {
    return { kind: "unresolved", reason: "symbolic_docker_tag", raw };
  }
  return parseNodePin(base);
}
