import fs from "node:fs";
import path from "node:path";

/**
 * The real `git` executable on PATH, resolved before a test's shim shadows it.
 * On Windows a bare `git` resolves only to `git.exe`.
 */
export function realGitPath(): string {
  const suffixes = process.platform === "win32" ? [".exe"] : [""];
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    if (!dir) continue;
    for (const suffix of suffixes) {
      const candidate = path.join(dir, `git${suffix}`);
      if (fs.existsSync(candidate)) return fs.realpathSync(candidate);
    }
  }
  throw new Error("git executable not found on PATH");
}
