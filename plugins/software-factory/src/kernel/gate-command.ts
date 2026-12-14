/**
 * One declared gate command: its wall, the env dirs it exports, and the host
 * load sampled around the run.
 */
import fs from "node:fs";
import path from "node:path";
import { hostOs, type Os } from "../core/os/index.js";
import { type ProcessResult, runProcess } from "../core/proc.js";
import { newSeamId } from "../core/seam-marker.js";
import {
  captureSeamTree,
  endSeam,
  trackSeamGroup,
} from "../core/seam-processes.js";
import { errorMessage } from "../core/text.js";
import { withGateLoad } from "./gate-load.js";
import { GATE_CAPTURE_CAP } from "./gates-normalise.js";
import type { GateCommandRun } from "./gates-types.js";
import type { GateConfig } from "./types.js";

export const GATE_TIMEOUT_SEC = 900;

/**
 * The wall one gate runs under: its declared `timeoutSec` when that is a
 * positive finite number, else the shared default. `runProcess` treats zero or
 * a negative wall as no timeout at all, so an invalid declaration must land on
 * the ceiling rather than disable it.
 */
export function gateTimeoutSec(gate: Pick<GateConfig, "timeoutSec">): number {
  const wall = gate.timeoutSec;
  return typeof wall === "number" && Number.isFinite(wall) && wall > 0
    ? wall
    : GATE_TIMEOUT_SEC;
}

/**
 * The directories a gate declared in `env`, exported as absolute paths. An
 * absolute declaration is exported unchanged and not created; a relative one
 * is resolved under the worktree (`cwd`) and created there, so the same
 * declaration yields a separate directory per worktree and concurrent runs
 * never share one.
 */
function gateEnvDirs(
  cwd: string,
  env: Record<string, string> | undefined,
): Record<string, string> | undefined {
  if (!env) return undefined;
  const dirs: Record<string, string> = {};
  for (const [name, dir] of Object.entries(env)) {
    if (path.isAbsolute(dir)) {
      dirs[name] = dir;
      continue;
    }
    const absolute = path.resolve(cwd, dir);
    try {
      fs.mkdirSync(absolute, { recursive: true });
    } catch (error) {
      throw new Error(
        `cannot create env dir ${name}="${dir}": ${errorMessage(error)}`,
      );
    }
    dirs[name] = absolute;
  }
  return dirs;
}

/**
 * The directory names a gate declares in `env` that name something inside the
 * worktree. Absolute values, values that lexically escape the worktree, and
 * values that resolve to its root are skipped, since there is nothing inside it
 * to exclude; in-worktree subdirectories are kept as written. The root and
 * escape checks ignore a trailing separator. Mechanical commits exclude these
 * so generated artifacts never leak into a commit.
 */
export function gateScratchDirs(
  gates: readonly Pick<GateConfig, "env">[],
): string[] {
  const dirs = new Set<string>();
  for (const gate of gates) {
    if (!gate.env) continue;
    for (const dir of Object.values(gate.env)) {
      if (dir === "" || path.isAbsolute(dir)) continue;
      const normalized = path.normalize(dir);
      const bare = normalized.endsWith(path.sep)
        ? normalized.slice(0, -1)
        : normalized;
      if (bare === "." || bare === ".." || bare.startsWith(`..${path.sep}`)) {
        continue;
      }
      dirs.add(dir);
    }
  }
  return [...dirs].sort();
}

/**
 * Runs one declared gate command with its env dirs created; its host load and
 * gate concurrency are sampled around the run. A shell scratch the host
 * reports as unusable is a start failure: no command runs and no env dir is
 * created, so the callers record infra instead of a verdict on the tree.
 */
export function runGateCommand(
  cwd: string,
  gate: GateConfig,
  command: string,
  extraEnv?: Record<string, string>,
  signal?: AbortSignal,
  os: Pick<Os, "shellScratchProblems"> = hostOs(),
): Promise<GateCommandRun> {
  return withGateLoad(async () => {
    const scratch = os.shellScratchProblems();
    if (scratch.length > 0) {
      return {
        code: 126,
        stdout: "",
        stderr: scratch.join("\n"),
        timedOut: false,
        aborted: false,
        durationMs: 0,
      };
    }
    let env: Record<string, string> | undefined;
    try {
      env = gateEnvDirs(cwd, gate.env);
    } catch (error) {
      // An env dir that cannot be created is an environment failure, not a
      // verdict on the tree: report it as a command that could not start so
      // callers record infra instead of rejecting the whole run.
      return {
        code: 126,
        stdout: "",
        stderr: errorMessage(error),
        timedOut: false,
        aborted: false,
        durationMs: 0,
      };
    }
    if (extraEnv) env = { ...env, ...extraEnv };
    const seamId = newSeamId();
    let pgid: number | undefined;
    let release: (() => void) | undefined;
    let capturedTree: number[] = [];
    let run: ProcessResult | undefined;
    const rootSpawnedAt = Date.now();
    try {
      run = await runProcess({
        cmd: command,
        cwd,
        env,
        signal,
        seam: seamId,
        timeoutSec: gateTimeoutSec(gate),
        maxOutputBytes: GATE_CAPTURE_CAP,
        onSpawn: (pid) => {
          pgid = pid;
          release = trackSeamGroup(cwd, pid, seamId);
        },
        onBeforeKill: (pid) => {
          capturedTree = captureSeamTree(pid);
        },
      });
      return run;
    } finally {
      const endedAt = Date.now();
      const roots = [];
      if (pgid !== undefined && pgid > 1) {
        roots.push({ pid: pgid, spawnedAt: rootSpawnedAt, endedAt });
      }
      await endSeam({
        seamId,
        pid: pgid,
        captured: capturedTree,
        abnormal:
          run === undefined ||
          run.timedOut ||
          run.aborted ||
          run.signal !== undefined,
        release,
        roots,
      });
    }
  });
}
