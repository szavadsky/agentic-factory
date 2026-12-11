/**
 * Shapes shared by the core process and environment helpers, so each
 * implementation module carries no public type of its own.
 */

import type { Writable } from "node:stream";
import type { SandboxCommand } from "./os/types.js";

/** Options one child environment is built from. */
export interface ChildEnvOptions {
  /** Extra names the run config allows (`envAllowlist`). */
  allow?: readonly string[];
  /** Values the caller sets explicitly; they always reach the child. */
  set?: Record<string, string>;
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
  durationMs: number;
  suspendDetected?: boolean;
  suspendGapMs?: number;
}

/** Options one `runProcess` invocation accepts. */
export interface RunProcessOptions {
  cmd: string | string[];
  cwd: string;
  /** Names the run config allows this child to inherit; `env` values land regardless. */
  envAllowlist?: readonly string[];
  env?: Record<string, string>;
  timeoutSec?: number;
  maxOutputBytes?: number;
  /** Written then closed; without it stdin closes at once. */
  stdin?: string;
  /** Aborts the child (group SIGTERM, then SIGKILL) and resolves with `aborted`. */
  signal?: AbortSignal;
  /** Receives the child's pid once its process group exists; not on spawn failure. */
  onSpawn?: (pid: number) => void;
  /** Seam id the child belongs to; marks its environment for reaping. */
  seam?: string;
  /** Runs synchronously before timeout/abort signals the child's group. */
  onBeforeKill?: (pid: number) => void;
  /** Per-spawn sandbox wrapper; absent means unwrapped. */
  sandbox?: SandboxCommand;
}

/** The ended seam whose tree and strays `endSeam` reaps. */
export interface EndedSeam {
  /** Seam id carried in `FACTORY_SEAM` by this seam's processes. */
  seamId: string;
  /** Leader pid/pgid of the ended seam, when a child process was spawned. */
  pid: number | undefined;
  /** Process groups snapshotted before the leader was signalled. */
  captured?: readonly number[];
  /** Whether the seam ended abnormally (timeout, abort, signal, or spawn error). */
  abnormal: boolean;
  /** Idempotent release callback from `trackSeamGroup`. */
  release?: () => void;
}
