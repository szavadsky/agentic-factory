import fs from "node:fs";
import path from "node:path";
import { removeTreeSync } from "../../src/core/fs-retry.js";
import { realGitPath } from "./real-git.js";
import { writeStubExecutable } from "./stub-exe.js";
import { makeTmp } from "./tmp.js";

/** A `git` shim ahead of the real one, and the args every spawn received. */
export interface GitCounter {
  /** One line per spawn, argv joined by a space; absent until the first. */
  logPath: string;
  read(): string[];
  /** Empties the log; the shim stays on PATH. */
  reset(): void;
  restore(): void;
}

/**
 * Interposes a `git` shim on PATH that logs every real invocation, so a test
 * can count execs instead of trusting the source's call shape. The shim is a
 * real executable on every host — a shebang script is unspawnable on Windows
 * and a bare `git` there resolves only to `git.exe` — and it inherits stdin,
 * so a payload piped to it reaches the real git. The real git it launches is
 * hidden, which leaves the shim's own stdio untouched (design item 25).
 */
export function installGitCounter(): GitCounter {
  const shimDir = makeTmp("factory-git-shim-");
  const logPath = path.join(shimDir, "spawns.log");
  const gitPath = realGitPath();
  writeStubExecutable(
    shimDir,
    "git",
    [
      'import fs from "node:fs";',
      "const args = process.argv.slice(2);",
      `fs.appendFileSync(${JSON.stringify(logPath)}, args.join(" ") + "\\n");`,
      `const child = Bun.spawn([${JSON.stringify(gitPath)}, ...args], {`,
      "  windowsHide: true,",
      '  stdin: "inherit",',
      '  stdout: "inherit",',
      '  stderr: "inherit",',
      "});",
      "process.exit(await child.exited);",
    ].join("\n"),
  );

  const originalPath = process.env.PATH;
  process.env.PATH = `${shimDir}${path.delimiter}${originalPath ?? ""}`;
  return {
    logPath,
    read(): string[] {
      if (!fs.existsSync(logPath)) return [];
      return fs.readFileSync(logPath, "utf8").split(/\r?\n/).filter(Boolean);
    },
    reset(): void {
      fs.writeFileSync(logPath, "");
    },
    restore: () => {
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
      removeTreeSync(shimDir);
    },
  };
}
