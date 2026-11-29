import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { removeAtFileEnd } from "../setup/tmp-cleanup.js";

/**
 * The temp base with the test harness's normalization: os.tmpdir() inherits
 * TMPDIR, and head-guard path math breaks when TMPDIR sits under
 * `/.factory-runtime`. Fall back to /tmp whenever the inherited dir looks
 * factory-owned or is missing.
 */
export function tmpBase(): string {
  const rawTmp = os.tmpdir() ?? "";
  return rawTmp && fs.existsSync(rawTmp) && !rawTmp.includes(".factory")
    ? rawTmp
    : "/tmp";
}

/** A temp dir that is removed when the test file ends. */
export function makeTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(tmpBase(), prefix));
  removeAtFileEnd(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
