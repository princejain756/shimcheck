function makePainter(useColor) {
  const wrap = (code) => (s) => (useColor ? `\x1b[${code}m${s}\x1b[0m` : s);
  return {
    bold: wrap("1"),
    dim: wrap("2"),
    red: wrap("31"),
    green: wrap("32"),
    yellow: wrap("33"),
    cyan: wrap("36"),
  };
}

export function formatHuman(report, { useColor = true, quiet = false } = {}) {
  const c = makePainter(useColor);
  const lines = [];

  if (!quiet) {
    const label = report.contract.packageName || report.root;
    const lockLabel = report.contract.lockfiles.length
      ? report.contract.lockfiles.map((l) => l.file).join(", ")
      : "none";
    const engineLabel = report.contract.enginesNode || "unset";
    const pmLabel = report.contract.packageManager || "unset";

    lines.push(c.bold(`shimcheck ${report.version}`) + c.dim(`  ${label}`));
    lines.push(
      c.dim(
        `  engines.node: ${engineLabel} | packageManager: ${pmLabel} | lockfile: ${lockLabel} | workflows: ${report.contract.workflows.length} | dockerfiles: ${report.contract.dockerfiles.length}`
      )
    );
  }

  if (report.findings.length === 0) {
    if (!quiet) {
      lines.push(c.green(`PASS`) + c.dim(`  0 contract mismatches (${report.elapsedMs}ms)`));
      if (report.unresolved.length > 0) {
        lines.push(
          c.dim(
            `  unresolved dynamic pins (${report.unresolved.length}): ${report.unresolved
              .map((u) => `${u.file}:${u.line} "${u.raw}"`)
              .join(", ")}`
          )
        );
      }
    }
    return lines.join("\n");
  }

  for (const f of report.findings) {
    const tag = f.severity === "error" ? c.red("ERROR") : c.yellow("WARN");
    lines.push(`  ${tag} ${c.cyan(`[${f.code}]`)} ${f.message}`);
  }

  if (!quiet) {
    lines.push(
      `${c.red("FAIL")}  ${report.counts.errors} error(s), ${report.counts.warnings} warning(s), ${report.counts.unresolved} unresolved (${report.elapsedMs}ms)`
    );
  }

  return lines.join("\n");
}
