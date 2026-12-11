import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { realGitPath } from "./real-git.js";
import { writeStubExecutable } from "./stub-exe.js";

/**
 * Interposes a `git` shim on PATH that logs every real invocation, so a test
 * can count execs instead of trusting the source's call shape. A bare `git`
 * resolves only to `git.exe` on Windows and a shebang script is unspawnable
 * there, so Windows carries the shim as a Bun stub; POSIX keeps the shell
 * script.
 */
export function installGitCounter(): { logPath: string; restore: () => void } {
  const shimDir = fs.mkdtempSync(path.join(os.tmpdir(), "factory-git-shim-"));
  const logPath = path.join(shimDir, "spawns.log");
  const gitPath = realGitPath();
  if (process.platform === "win32") {
    writeStubExecutable(
      shimDir,
      "git",
      [
        'import fs from "node:fs";',
        "const args = process.argv.slice(2);",
        `fs.appendFileSync(${JSON.stringify(logPath)}, args.join(" ") + "\\n");`,
        `const child = Bun.spawn([${JSON.stringify(gitPath)}, ...args], {`,
        '  stdin: "inherit",',
        '  stdout: "inherit",',
        '  stderr: "inherit",',
        "});",
        "process.exit(await child.exited);",
      ].join("\n"),
    );
  } else {
    fs.writeFileSync(
      path.join(shimDir, "git"),
      `#!/bin/sh\nprintf '%s\\n' "$*" >> '${logPath}'\nexec '${gitPath}' "$@"\n`,
      { mode: 0o755 },
    );
  }

  const originalPath = process.env.PATH;
  process.env.PATH = `${shimDir}${path.delimiter}${originalPath ?? ""}`;
  return {
    logPath,
    restore: () => {
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
      fs.rmSync(shimDir, { recursive: true, force: true });
    },
  };
}
