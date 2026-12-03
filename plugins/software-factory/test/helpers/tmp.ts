import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { removeAtFileEnd } from "../setup/tmp-cleanup.js";

function insideGitRepo(dir: string): boolean {
  let current = fs.realpathSync(dir);
  for (;;) {
    if (fs.existsSync(path.join(current, ".git"))) return true;
    const parent = path.dirname(current);
    if (parent === current) return false;
    current = parent;
  }
}

/**
 * The temp base with the test harness's normalization: os.tmpdir() inherits
 * TMPDIR, and head-guard, fixture and config-root checks break when TMPDIR
 * sits under `/.factory-runtime` or inside a git repository (such as a gate's
 * worktree-relative `.cache/gate`). Fall back to /tmp whenever the inherited
 * dir is missing, factory-owned, or inside a git checkout.
 */
export function tmpBase(): string {
  const rawTmp = os.tmpdir() ?? "";
  return rawTmp &&
    fs.existsSync(rawTmp) &&
    !rawTmp.includes(".factory") &&
    !insideGitRepo(rawTmp)
    ? rawTmp
    : "/tmp";
}

/** Write a file under a temp base, creating parent dirs. */
export function writeTmpFile(base: string, rel: string, content: string): void {
  const file = path.join(base, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, "utf8");
}

/** A temp dir that is removed when the test file ends. */
export function makeTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(tmpBase(), prefix));
  removeAtFileEnd(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

export function tempPoolPaths(): { sessionsDir: string; goalDir: string } {
  const sessionsDir = makeTmp("quota-pools-");
  return { sessionsDir, goalDir: path.join(sessionsDir, "demo") };
}
