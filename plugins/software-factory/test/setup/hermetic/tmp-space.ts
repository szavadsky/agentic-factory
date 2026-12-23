// Every launch runs the tmp-headroom preflight, so a nearly full host temp
// filesystem would refuse unrelated launch tests. Report ample free space; a
// test of the refusal replaces `fs.statfsSync` on top of this. A side-effect
// module: a test that spawns the CLI passes it as `--preload`.
import fs from "node:fs";
import { hermeticGuardActive } from "./violations.js";

if (hermeticGuardActive) {
  const statfs = fs.statfsSync;
  fs.statfsSync = ((path: fs.PathLike) => ({
    ...statfs(path),
    bavail: Number.MAX_SAFE_INTEGER,
  })) as typeof fs.statfsSync;
}
