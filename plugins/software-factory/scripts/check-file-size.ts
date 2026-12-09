import fs from "node:fs";
import path from "node:path";
import { hostOs } from "../src/core/os/index.js";

const LIMIT = 500;

/** A file on the allowlist names the split task that removes it. */
const REMOVER = /^split-[a-z0-9-]+$/;

function lineCount(file: string): number {
  const text = fs.readFileSync(file, "utf8");
  return text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
}

function collect(dir: string, out: string[]): void {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== "node_modules") collect(full, out);
    } else if (entry.name.endsWith(".ts")) {
      out.push(full);
    }
  }
}

export interface FileSizeCheck {
  /** Failures; empty means the tree passes. */
  problems: string[];
  /** The gate's success line. */
  summary: string;
}

/** Checks every `src`, `scripts` and `test` file under `root` against the limit. */
export function checkFileSize(root: string): FileSizeCheck {
  const allowlist = path.join(root, "config/file-size-allowlist.json");
  const files: string[] = [];
  for (const dir of ["src", "scripts", "test"]) {
    const full = path.join(root, dir);
    if (fs.existsSync(full)) collect(full, files);
  }

  const oversized = files
    .map((file) => ({ file, lines: lineCount(file) }))
    .filter(({ lines }) => lines > LIMIT)
    .map(({ file }) => hostOs().repoPath(path.relative(root, file)))
    .sort();
  const allowed: Record<string, string> = JSON.parse(
    fs.readFileSync(allowlist, "utf8"),
  );
  const problems: string[] = [];

  for (const file of oversized) {
    if (!(file in allowed)) {
      problems.push(
        `${file}: ${lineCount(path.join(root, file))} lines; add it to ${allowlist} with its remover slug`,
      );
    }
  }
  for (const [file, remover] of Object.entries(allowed)) {
    if (!oversized.includes(file)) {
      problems.push(
        `${file}: allowlisted but not over ${LIMIT} lines; remove the entry`,
      );
    }
    if (!REMOVER.test(remover)) {
      problems.push(`${file}: remover "${remover}" is not a split-* task`);
    }
  }

  return {
    problems,
    summary: `file size: ${files.length} file(s) checked, ${oversized.length} allowlisted`,
  };
}

if (import.meta.main) {
  const root = process.argv[2] ?? process.cwd();
  const report = checkFileSize(root);
  for (const problem of report.problems) console.error(problem);
  if (report.problems.length > 0) process.exit(1);
  console.log(report.summary);
}
