/**
 * Shapes shared by the core process and environment helpers, so each
 * implementation module carries no public type of its own.
 */

import type { Writable } from "node:stream";
import type { SandboxCommand } from "./os/types.js";
import type { RunBudgetWatch } from "./run-budget-types.js";

/** Options one child environment is built from. */
export interface ChildEnvOptions {
  /** Values the caller sets explicitly; an undefined value deletes an inherited name, and a defined one always reaches the child. */
  set?: Record<string, string | undefined>;
  /** Parent environment; callers default to `process.env`, tests pass a fixture. */
  source?: NodeJS.ProcessEnv;
  /** Seam id this child belongs to; sets the `FACTORY_SEAM` marker. */
  seam?: string;
}

/** The writable half of a child's stdin pipe. */
export type StdinPipe = Pick<Writable, "on" | "write" | "end">;

/** The result of one process run, bounded and timed by the runner. */
export interface ProcessResult {
  code: number | null;
  signal?: string;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  /** The run ended because `signal` fired; the child was killed, not reaped. */
  aborted: boolean;
  /**
   * Distinct unresolved infra evidence, set only after abort/timeout when termination was not verified: the start identity could not be proven so no group was signalled, or the leader had not exited when the run returned. Absent when the leader's exit was observed. Kept beside timedOut/aborted/code, never replacing them.
   */
  cleanupUnresolved?: string;
  /** Distinct evidence that no process started (synchronous spawn throw or child error before exit), carrying the spawn error message; absent when a process ran, so callers can tell unspawnable from a real exit-1. Kept beside code/stderr, never replacing them. */
  spawnFailed?: string;
  durationMs: number;
  suspendDetected?: boolean;
  suspendGapMs?: number;
  /** Bytes the bounded stream capture dropped from the middle; absent when complete. */
  outputDroppedBytes?: number;
}

/** Options one `runProcess` invocation accepts. */
export interface RunProcessOptions {
  cmd: string | string[];
  cwd: string;
  /** Values the caller sets explicitly; an `undefined` value deletes the name even when the inherited environment carries it. */
  env?: Record<string, string | undefined>;
  timeoutSec?: number;
  /** Active run-time limit with shared recorded waits excluded. */
  budget?: RunBudgetWatch;
  maxOutputBytes?: number;
  /** Written then closed; without it stdin closes at once. */
  stdin?: string;
  /** Aborts the child (group SIGTERM, then SIGKILL) and resolves with `aborted`. */
  signal?: AbortSignal;
  /** Receives the child's pid once its process group exists; not on spawn failure. */
  onSpawn?: (pid: number) => void;
  /** Seam id the child belongs to; marks its environment for reaping and, on job hosts, enrolls it in the seam's job before it runs. */
  seam?: string;
  /** Runs synchronously before timeout/abort signals the child's group. */
  onBeforeKill?: (pid: number) => void;
  /** Called for each decoded chunk as it arrives; bounded capture is unchanged. */
  onOutput?: (stream: "stdout" | "stderr", chunk: string) => void;
  /** Per-spawn sandbox wrapper; absent means unwrapped. */
  sandbox?: SandboxCommand;
}

/** One live tracked seam: its directory key, leader pgid and marker id. */
export interface SeamEntry {
  dir: string;
  pgid: number;
  seamId: string;
}

/** One process spawn that belongs to a seam. */
export interface SeamRoot {
  /** Leader pid of this spawn. */
  pid: number;
  /** Epoch-ms wall clock at the spawn call. */
  spawnedAt: number;
  /** Epoch-ms wall clock at observed exit. */
  endedAt: number;
}

/** One shutdown registry claim: its leader pid and the optional OS start token it carries. */
export interface ChildGroupClaim {
  readonly pid: number;
  /** The leader's start token captured at registration; absent when the host would not say. */
  readonly token: string | undefined;
}

/**
 * The start proof one tree capture observed for a group, bound to the member
 * pid whose start value was captured. The start value alone is coarse (e.g.
 * second-granularity `lstart`) and only proves that pid.
 */
export type CapturedGroupIdentity =
  | { readonly pid: number; readonly startedAt: number }
  | { readonly pid: number; readonly token: string };

/** A process group captured in a tree snapshot with the identity that snapshot proved. */
export interface CapturedGroup {
  readonly pgid: number;
  /** Absent when neither the snapshot nor the host names the group's start. */
  readonly identity: CapturedGroupIdentity | undefined;
}
/** The ended seam whose tree and strays `endSeam` reaps. */
export interface EndedSeam {
  /** Seam id carried in `FACTORY_SEAM` by this seam's processes. */
  seamId: string;
  /** Leader pid/pgid of the ended seam, when a child process was spawned. */
  pid: number | undefined;
  /** Leader plus every other spawn joined to the seam. */
  roots: readonly SeamRoot[];
  /** Process groups snapshotted before the leader was signalled, with the identity that snapshot observed. */
  captured?: readonly CapturedGroup[];
  /** Whether the seam ended abnormally (timeout, abort, signal, or spawn error). */
  abnormal: boolean;
  /** Idempotent release callback from `trackSeamGroup`. */
  release?: () => void;
}
