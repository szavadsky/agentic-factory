/**
 * One declared gate command: its wall, the env dirs it exports, and the host
 * load sampled around the run.
 */
import fs from "node:fs";
import path from "node:path";
import { runProcess } from "../core/proc.js";
import { withGateLoad } from "./gate-load.js";
import { reapStrayGroups, trackGateGroup } from "./gate-processes.js";
import { GATE_OUTPUT_CAP } from "./gates-normalise.js";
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
 * The directories a gate declared in `env`, created under its worktree and
 * exported as absolute paths. `cwd` is the worktree, so the same declaration
 * yields a separate directory per worktree and concurrent runs never share one.
 */
function gateEnvDirs(
  cwd: string,
  env: Record<string, string> | undefined,
): Record<string, string> | undefined {
  if (!env) return undefined;
  const dirs: Record<string, string> = {};
  for (const [name, dir] of Object.entries(env)) {
    const absolute = path.resolve(cwd, dir);
    try {
      fs.mkdirSync(absolute, { recursive: true });
    } catch (error) {
      throw new Error(
        `cannot create env dir ${name}="${dir}": ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    dirs[name] = absolute;
  }
  return dirs;
}

/**
 * Runs one declared gate command with its env dirs created; its host load and
 * gate concurrency are sampled around the run.
 */
export function runGateCommand(
  cwd: string,
  gate: GateConfig,
  command: string,
  extraEnv?: Record<string, string>,
): Promise<GateCommandRun> {
  return withGateLoad(async () => {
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
        stderr: error instanceof Error ? error.message : String(error),
        timedOut: false,
        aborted: false,
        durationMs: 0,
      };
    }
    if (extraEnv) env = { ...env, ...extraEnv };
    let release: (() => void) | undefined;
    try {
      const run = await runProcess({
        cmd: command,
        cwd,
        env,
        timeoutSec: gateTimeoutSec(gate),
        maxOutputBytes: GATE_OUTPUT_CAP * 4,
        onSpawn: (pid) => {
          release = trackGateGroup(cwd, pid);
        },
      });
      if (run.timedOut) await reapStrayGroups(cwd);
      return run;
    } finally {
      release?.();
    }
  });
}
