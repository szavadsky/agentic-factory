import fs from "node:fs";
import path from "node:path";
import type { SandboxCommand } from "../../src/core/os/index.js";

export const BWRAP = Bun.which("bwrap");

/** Base bwrap profile read-only at `/` with no writable binds yet. */
export function bwrapBase(extraArgs: readonly string[] = []): SandboxCommand {
  if (!BWRAP) throw new Error("bwrap is not installed");
  return {
    binary: BWRAP,
    args: [
      "--ro-bind",
      "/",
      "/",
      "--dev",
      "/dev",
      "--proc",
      "/proc",
      "--unshare-all",
      "--share-net",
      "--die-with-parent",
      ...extraArgs,
    ],
  };
}

/** A wrapper that records each invocation's argv and hands over to bwrap. */
export function recordingWrapper(dir: string, log: string): string {
  if (!BWRAP) throw new Error("bwrap is not installed");
  const file = path.join(dir, "factory-sandbox");
  fs.writeFileSync(
    file,
    `#!/bin/sh\nprintf '%s\\n' "$*" >> ${JSON.stringify(log)}\nexec ${JSON.stringify(BWRAP)} "$@"\n`,
    { mode: 0o755 },
  );
  return file;
}
