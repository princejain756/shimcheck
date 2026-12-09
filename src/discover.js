import fs from "node:fs";
import path from "node:path";

export const LOCKFILE_TO_PM = {
  "package-lock.json": "npm",
  "npm-shrinkwrap.json": "npm",
  "pnpm-lock.yaml": "pnpm",
  "yarn.lock": "yarn",
  "bun.lockb": "bun",
  "bun.lock": "bun",
};

const SKIP_DIRS = new Set([
  "node_modules",
  ".git",
  "dist",
  "build",
  ".next",
  ".nuxt",
  ".output",
  "coverage",
  "vendor",
  "tmp",
]);

function safeStat(p) {
  try {
    return fs.statSync(p);
  } catch {
    return null;
  }
}

function safeReaddir(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

export function discoverRepoArtifacts(rootDir) {
  const root = path.resolve(rootDir);
  const artifacts = {
    root,
    packageJson: null,
    lockfiles: [],
    pinFiles: [],
    dockerfiles: [],
    composeFiles: [],
    workflows: [],
    pnpmWorkspace: null,
    yarnrc: null,
  };

  const pkgPath = path.join(root, "package.json");
  if (safeStat(pkgPath)?.isFile()) {
    artifacts.packageJson = pkgPath;
  }

  for (const [lockName, pm] of Object.entries(LOCKFILE_TO_PM)) {
    const lp = path.join(root, lockName);
    if (safeStat(lp)?.isFile()) {
      artifacts.lockfiles.push({ file: lockName, path: lp, pm });
    }
  }

  for (const name of [".nvmrc", ".node-version", ".tool-versions", "mise.toml", ".mise.toml", ".rtx.toml"]) {
    const p = path.join(root, name);
    if (safeStat(p)?.isFile()) {
      artifacts.pinFiles.push({ name, path: p });
    }
  }

  if (safeStat(path.join(root, "pnpm-workspace.yaml"))?.isFile()) {
    artifacts.pnpmWorkspace = path.join(root, "pnpm-workspace.yaml");
  }
  if (safeStat(path.join(root, ".yarnrc.yml"))?.isFile()) {
    artifacts.yarnrc = path.join(root, ".yarnrc.yml");
  }

  for (const name of ["docker-compose.yml", "docker-compose.yaml", "compose.yml", "compose.yaml"]) {
    const p = path.join(root, name);
    if (safeStat(p)?.isFile()) {
      artifacts.composeFiles.push(p);
    }
  }

  // Root & shallow standard Docker dirs (up to depth 2, skip fixtures/tests)
  const scanDirs = [
    root,
    path.join(root, "docker"),
    path.join(root, "deploy"),
    path.join(root, ".docker"),
  ];
  const seenDocker = new Set();
  for (const dir of scanDirs) {
    for (const ent of safeReaddir(dir)) {
      if (!ent.isFile() || SKIP_DIRS.has(ent.name)) continue;
      if (
        ent.name === "Dockerfile" ||
        ent.name.startsWith("Dockerfile.") ||
        ent.name.endsWith(".Dockerfile")
      ) {
        const full = path.join(dir, ent.name);
        if (!seenDocker.has(full)) {
          seenDocker.add(full);
          artifacts.dockerfiles.push(full);
        }
      }
    }
  }

  const wfDir = path.join(root, ".github", "workflows");
  for (const ent of safeReaddir(wfDir)) {
    if (!ent.isFile()) continue;
    if (ent.name.endsWith(".yml") || ent.name.endsWith(".yaml")) {
      artifacts.workflows.push(path.join(wfDir, ent.name));
    }
  }

  return artifacts;
}
