/**
 * The Windows shell-scratch checks: one long-lived `sh` anchor pins the
 * shared MSYS `/tmp` mount to the native temp for the factory's lifetime;
 * a clean verdict caches while it lives, problems re-probe at most minutely.
 * The probe spawn's own stderr is dropped, so a warning from it never
 * reaches gate output; a failed spawn is a problem, not a throw, because
 * the gate runner records it as infra.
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

/** The Windows shell-scratch API over injected primitives. */
export function windowsShellScratchApi(
  primitives: OsPrimitives,
): Pick<Os, "nativeTempRoot" | "shellScratchProblems" | "packageBinary"> {
  let anchor: ShellAnchorHandle | undefined;
  let cached: string[] | undefined;
  let probedAt = 0;
  const now = (): number => primitives.now?.() ?? Date.now();
  const ensureAnchor = (): void => {
    if (anchor?.isAlive()) return;
    anchor = undefined;
    if (primitives.spawnShellAnchor === undefined) return;
    const userTemp = windowsTempRoot();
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
      return [
        `Git shell /tmp cannot be probed: ${errorMessage(err)}; operator: put Git for Windows sh on PATH and re-run`,
      ];
    }
    const userTemp = windowsTempRoot();
    const exists = target !== undefined && pathExists(primitives, target);
    const problems = scratchProblems(
      target,
      exists,
      target !== undefined && exists && canWrite(target),
      userTemp,
    );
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
      if (cached && cached.length === 0 && anchorWasAlive) return cached;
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
