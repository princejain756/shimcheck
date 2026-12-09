# shimcheck

Checks Node.js runtime pins, `packageManager`, lockfiles, `.github/workflows`, `Dockerfile`, and Compose files against each other in one zero-dependency CLI pass.

```bash
npx --yes github:princejain756/shimcheck
```

## Why

Node projects regularly declare one runtime or package manager in `package.json`, commit a different lockfile, pin another Node version in `.nvmrc` or `.github/workflows`, and copy a nonexistent lockfile in `Dockerfile`. Most linters inspect only one file format, so container builds and CI workflows break on the seam between files.

Real failure caught on `HarryMofoka/anyResume-AI`:

```text
shimcheck 0.1.0  anyresume-ai
  engines.node: unset | packageManager: npm@10.8.2 | lockfile: package-lock.json | workflows: 2 | dockerfiles: 1
  ERROR [DOCKER_MISSING_COPY_LOCKFILE] Dockerfile:7 COPY pnpm-lock.yaml references pnpm-lock.yaml (pnpm), which does not exist in repo root (found package-lock.json).
  ERROR [DOCKER_PM_MISMATCH] Dockerfile:8 runs "pnpm install" (pnpm), contradicting package.json packageManager "npm@10.8.2".
  ERROR [DOCKER_PM_MISMATCH] Dockerfile:16 runs "pnpm build" (pnpm), contradicting package.json packageManager "npm@10.8.2".
FAIL  3 error(s), 0 warning(s), 0 unresolved (4ms)
```

Clean pass on `actualbudget/actual` (40 workflows and 2 Dockerfiles):

```text
shimcheck 0.1.0  actual
  engines.node: >=22.18.0 | packageManager: yarn@4.19.0 | lockfile: yarn.lock | workflows: 40 | dockerfiles: 2
PASS  0 contract mismatches (9ms)
```

## Usage

```bash
# Audit current directory
npx --yes github:princejain756/shimcheck

# Audit a specific repository path with JSON output
npx --yes github:princejain756/shimcheck ./path/to/repo --json

# Fail CI if dynamic pins (${{ vars.NODE }}, lts/*) remain unresolved
npx --yes github:princejain756/shimcheck --strict

# Only print findings (silent on pass)
npx --yes github:princejain756/shimcheck --quiet
```

Exit codes: `0` pass, `1` contract errors found (or unresolved pins with `--strict`), `2` invalid CLI usage or missing directory.

## What It Checks

| Code | Severity | What it catches |
| --- | --- | --- |
| `LOCKFILE_MULTIPLE` | error | Two or more distinct lockfiles in root (`package-lock.json`, `pnpm-lock.yaml`, `yarn.lock`, `bun.lock`/`bun.lockb`) |
| `PM_LOCKFILE_MISMATCH` | error | `package.json` `packageManager` disagrees with the committed root lockfile |
| `DOCKER_MISSING_COPY_LOCKFILE` | error | Non-wildcard `COPY <lockfile>` in `Dockerfile` references a lockfile absent from repo root |
| `DOCKER_PM_MISMATCH` | error | `Dockerfile` `COPY` or `RUN <pm>` contradicts `packageManager` or committed lockfile |
| `CI_PM_MISMATCH` | error | Root `.github/workflows` step (`cache:`, `pnpm/action-setup`, `<pm> install`/`ci`) contradicts repo package manager |
| `MISSING_SCRIPT` | error | Root `Dockerfile` or CI calls `<pm> run <script>` (or `npm`/`pnpm test`) missing from `package.json` `scripts` |
| `NODE_ENGINE_VIOLATION` | error | Single Node pin (`.nvmrc`, `.node-version`, `.tool-versions`, `mise.toml`, `Dockerfile`, single CI pin) violates `engines.node` |
| `NODE_MATRIX_ENGINE_MISMATCH` | warn | Multi-version CI matrix entry fails `engines.node` (for example, legacy test workflows) |
| `NODE_PIN_CONFLICT` | error | Single-version local/container Node pins have zero version intersection across files |

## Benchmark (15 Public Repositories)

Measured on Mac mini (Node.js v25+, warm disk, cold CLI subprocess wall time per repo): `26.3ms` min, `29.2ms` median, `33.8ms` max (`442.3ms` total across all 15 repos). Zero false failures across the 13 consistent repositories.

| Repository | Status | Wall Time | Findings | Scanned Files |
| --- | --- | --- | --- | --- |
| `HarryMofoka/anyResume-AI` | fail | 27.8ms | 3 errors | 2 workflows, 1 Dockerfile |
| `louislam/uptime-kuma` | fail | 33.8ms | 15 errors | 23 workflows |
| `actualbudget/actual` | pass | 33.8ms | 0 errors | 40 workflows, 2 Dockerfiles |
| `axios/axios` | pass | 29.3ms | 0 errors | 8 workflows |
| `browserbase/stagehand` | pass | 31.6ms | 0 errors | 6 workflows |
| `dienarvaez1/photography-site` | pass | 26.8ms | 0 errors | 3 workflows |
| `eemeli/yaml` | pass | 29.2ms | 0 errors, 1 unresolved | 6 workflows |
| `expressjs/express` | pass | 28.7ms | 0 errors, 2 warnings, 2 unresolved | 5 workflows |
| `fastify/fastify` | pass | 29.4ms | 0 errors, 6 unresolved | 20 workflows |
| `hnoe77024-oss/sofia-command-os` | pass | 26.3ms | 0 errors | 1 workflow |
| `honojs/hono` | pass | 28.7ms | 0 errors | 7 workflows |
| `inngest/inngest-js` | pass | 27.7ms | 0 errors, 1 unresolved | 6 workflows |
| `umami-software/umami` | pass | 30.9ms | 0 errors | 5 workflows, 1 Dockerfile |
| `vercel/ai` | pass | 29.1ms | 0 errors, 1 unresolved | 12 workflows |
| `vitejs/vite` | pass | 29.2ms | 0 errors | 13 workflows |

On `louislam/uptime-kuma`, `shimcheck` flagged `.github/workflows/autofix.yml:47` running `npm run tsc` (`continue-on-error: true` masking an undefined `tsc` script) plus 14 workflow `node-version` pins (`20`, `24`, `25`) lagging behind `engines.node: ">= 26.2.0"`.

## Design Choices and Limitations

- **Zero dependencies**: Uses only built-in `node:fs`, `node:path`, and `node:process` with custom semver interval intersection math, Dockerfile continuation parsing, and an indentation-aware GitHub Actions YAML scanner.
- **Conservative defaults**: Skips `npm install -g <tool>`, `npx`/`bunx`, `bun test` (native test runner), `oven-sh/setup-bun` without `bun install`, `--filter`/`--prefix`/`working-directory`/`cd <subdir>` sub-package commands, multi-lockfile wildcard globs (`*.yaml*`), and `setup-node` `cache-dependency-path` outside repo root.
- **Unresolved dynamic values**: Pins using `${{ vars.* }}`, `$ARG` without a Dockerfile default, or `lts/*` are reported under `unresolved` rather than guessed as mismatches.
- **Scope**: Audits the target directory root (`package.json`, lockfiles, `.nvmrc`, `.node-version`, `.tool-versions`, `mise.toml`, `Dockerfile*`, `compose*.yml`, `.github/workflows/*.yml`). For standalone sub-apps inside a monorepo, pass the sub-package directory path.

## License

MIT
