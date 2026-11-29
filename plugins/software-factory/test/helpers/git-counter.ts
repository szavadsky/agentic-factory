import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Interposes a `git` shim on PATH that logs every real invocation, so a test
 * can count execs instead of trusting the source's call shape.
 */
export function installGitCounter(): { logPath: string; restore: () => void } {
  const shimDir = fs.mkdtempSync(path.join(os.tmpdir(), "factory-git-shim-"));
  const logPath = path.join(shimDir, "spawns.log");
  const realGit = execFileSync("/bin/sh", ["-c", "command -v git"], {
    encoding: "utf8",
  }).trim();
  fs.writeFileSync(
    path.join(shimDir, "git"),
    `#!/bin/sh\nprintf '%s\\n' "$*" >> '${logPath}'\nexec '${realGit}' "$@"\n`,
    { mode: 0o755 },
  );

  const originalPath = process.env.PATH;
  process.env.PATH = `${shimDir}:${originalPath ?? ""}`;
  return {
    logPath,
    restore: () => {
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
      fs.rmSync(shimDir, { recursive: true, force: true });
    },
  };
}
