import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { removeFileSync } from "../src/core/fs-retry.js";
import { hostOs } from "../src/core/os/index.js";

/** The format gate's exit code and the console output it kept. */
export interface FormatGateResult {
  /** Biome's exit status; 127 when biome itself could not start. */
  code: number;
  /** Biome's stdout and stderr, in that order. */
  output: string;
}

/**
 * The format gate for the package at `root`. With `reportFile`, biome writes
 * its SARIF report there — one result per offending file, CRLF-only files
 * included — so the kernel names the files from the report instead of a
 * console stream a cap can truncate; the console keeps only biome's short
 * error summary. Without `reportFile` (a direct `bun run format`), biome's
 * formatted diffs stay on the console. A stale report is removed first, so a
 * biome that fails to start leaves no report behind.
 */
export function runFormatGate(
  root: string,
  reportFile?: string,
): FormatGateResult {
  const bin = path.join(root, "node_modules", ".bin");
  const resolved = hostOs().packageBinary(bin, "biome");
  if (resolved === undefined) {
    return {
      code: 127,
      output: "biome is not installed; run bun install\n",
    };
  }
  const args = ["format"];
  if (reportFile) {
    removeFileSync(reportFile);
    fs.mkdirSync(path.dirname(reportFile), { recursive: true });
    args.push("--reporter=sarif", `--reporter-file=${reportFile}`);
  }
  args.push(".");
  const result = spawnSync(resolved, args, {
    windowsHide: true,
    cwd: root,
    encoding: "utf8",
  });
  const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
  if (result.error) {
    return { code: 127, output: `${output}${result.error.message}\n` };
  }
  return { code: result.status ?? 1, output };
}

if (import.meta.main) {
  const root = path.resolve(
    process.argv[2] ?? path.join(import.meta.dir, ".."),
  );
  const sarifPath = process.env.FACTORY_SARIF_PATH;
  const result = runFormatGate(
    root,
    sarifPath ? path.resolve(sarifPath) : undefined,
  );
  process.stderr.write(result.output);
  process.exit(result.code);
}
