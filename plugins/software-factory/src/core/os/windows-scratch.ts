/**
 * The Windows shell-scratch checks: one long-lived `sh` anchor pins the
 * shared MSYS `/tmp` mount to the native temp for the factory's lifetime.
 * A clean verdict caches while the anchor lives, but the target it proved
 * is revalidated locally on every call — present directory, writable,
 * outside every checkout, with no spawn and no write there — because the
 * anchor pins the path mapping, not the directory's continued suitability.
 * Problems re-probe at most minutely. The probe spawn's own stderr is
 * dropped, so a warning from it never reaches gate output; a failed spawn
 * is a problem, not a throw, because the gate runner records it as infra.
 */

import fs from "node:fs";
import nodeOs from "node:os";
import path from "node:path";
import { errorMessage } from "../text.js";
import { scratchProblems } from "./shell-scratch.js";
import { errorCode, packageBinaryApi, pathExists } from "./shared.js";
import type { Os, OsPrimitives, ShellAnchorHandle } from "./types.js";

/** One `sh` spawn: the configured `/tmp` target (`cygpath -w`), stderr dropped. */
const SHELL_SCRATCH_PROBE = "cygpath -w /tmp 2>/dev/null";
const SHELL_SCRATCH_PROBE_TIMEOUT_MS = 30_000;
const SHELL_SCRATCH_REPROBE_MS = 60_000;
const SHELL_ANCHOR_COMMAND = "read _";
const WINDOWS_PACKAGE_SUFFIXES = [".exe", ".cmd", ".bat", ""] as const;
const PINNED_BY_PRIOR_MSYS =
  "/tmp is pinned by an MSYS process started before the factory; ending all Git-for-Windows sh/bash processes (or restarting the factory after they exit) heals it.";

/** The user temp the `usertemp` mount belongs at: the preflight's remedy target. */
export function windowsTempRoot(): string {
  const local = process.env.LOCALAPPDATA;
  const base =
    local !== undefined && path.isAbsolute(local)
      ? local
      : path.join(nodeOs.homedir(), "AppData", "Local");
  return path.join(base, "Temp");
}

/** The configured `/tmp` target; absent when `cygpath` did not resolve it. */
function probeShellScratchTarget(primitives: OsPrimitives): string | undefined {
  const run = (): string =>
    primitives.exec("sh", ["-c", SHELL_SCRATCH_PROBE], {
      timeoutMs: SHELL_SCRATCH_PROBE_TIMEOUT_MS,
    });
  let output: string;
  try {
    output = run();
  } catch (err) {
    if (errorCode(err) !== "ETIMEDOUT") throw err;
    output = run();
  }
  const lines = output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "");
  return lines.at(-1);
}

/** Whether `target` accepts a write, read without writing to it. */
function canWrite(target: string): boolean {
  try {
    fs.accessSync(target, fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/** Whether `target` is present as a directory, read without writing to it. */
function isScratchDirectory(target: string): boolean {
  try {
    return fs.statSync(target).isDirectory();
  } catch {
    return false;
  }
}

/**
 * The local suitability verdict for a known `target`: present directory,
 * writable, outside every checkout. No spawn and no write, so a stable
 * clean verdict rechecks `target` at syscall cost only.
 */
function localProblems(
  primitives: OsPrimitives,
  target: string | undefined,
): string[] {
  if (target === undefined) {
    return scratchProblems(undefined, false, false, windowsTempRoot(), false);
  }
  const exists = pathExists(primitives, target);
  const directory = exists && isScratchDirectory(target);
  return scratchProblems(
    target,
    exists,
    directory && canWrite(target),
    windowsTempRoot(),
    directory,
  );
}

/** The Windows shell-scratch API over injected primitives. */
export function windowsShellScratchApi(
  primitives: OsPrimitives,
): Pick<Os, "nativeTempRoot" | "shellScratchProblems" | "packageBinary"> {
  let anchor: ShellAnchorHandle | undefined;
  let cached: string[] | undefined;
  let healthyTarget: string | undefined;
  let probedAt = 0;
  const now = (): number => primitives.now?.() ?? Date.now();
  const ensureAnchor = (): void => {
    if (anchor?.isAlive()) return;
    anchor = undefined;
    if (primitives.spawnShellAnchor === undefined) return;
    const userTemp = windowsTempRoot();
    // MSYS resolves and shares its `/tmp` mount from the first MSYS
    // process's TMP/TEMP/TMPDIR, so pin the anchor to the native Windows
    // user temp without TMPDIR instead of inheriting a gate's worktree scratch.
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      TMP: userTemp,
      TEMP: userTemp,
    };
    delete env.TMPDIR;
    try {
      anchor = primitives.spawnShellAnchor({
        executable: "sh",
        args: ["-c", SHELL_ANCHOR_COMMAND],
        env,
      });
    } catch {
      anchor = undefined;
    }
  };
  const probeProblems = (): string[] => {
    let target: string | undefined;
    try {
      target = probeShellScratchTarget(primitives);
    } catch (err) {
      healthyTarget = undefined;
      return [
        `Git shell /tmp cannot be probed: ${errorMessage(err)}; operator: put Git for Windows sh on PATH and re-run`,
      ];
    }
    const userTemp = windowsTempRoot();
    const problems = localProblems(primitives, target);
    healthyTarget = problems.length === 0 ? target : undefined;
    if (problems.length === 0 || target === undefined) return problems;
    if (
      path.resolve(target).toLowerCase() ===
      path.resolve(userTemp).toLowerCase()
    ) {
      return problems;
    }
    return problems.map((problem) => `${problem} ${PINNED_BY_PRIOR_MSYS}`);
  };
  return {
    nativeTempRoot: windowsTempRoot,
    ...packageBinaryApi(primitives, WINDOWS_PACKAGE_SUFFIXES),
    shellScratchProblems: () => {
      const anchorWasAlive = anchor?.isAlive() ?? false;
      ensureAnchor();
      if (cached && cached.length === 0 && anchorWasAlive) {
        // The anchor pins the mapping, not the target's continued
        // suitability: revalidate the proven target locally (no spawn,
        // no write) and fall through to a re-probe only on drift.
        if (
          healthyTarget !== undefined &&
          localProblems(primitives, healthyTarget).length === 0
        ) {
          return cached;
        }
      }
      if (
        cached &&
        cached.length > 0 &&
        now() - probedAt < SHELL_SCRATCH_REPROBE_MS
      ) {
        return cached;
      }
      const problems = probeProblems();
      cached = problems;
      probedAt = now();
      return problems;
    },
  };
}
