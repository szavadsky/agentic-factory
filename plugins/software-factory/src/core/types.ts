/**
 * Shapes shared by the core process, environment and sandbox helpers, so each
 * implementation module carries no public type of its own.
 */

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

/**
 * One sandbox wrapper: `binary` plus its leading flags (for bwrap: namespace
 * and mount arguments). The wrapped command follows `--`.
 */
export interface SandboxCommand {
  binary: string;
  args: readonly string[];
}

/** Records directory access for one sandboxed harness spawn. */
export interface RecordsAccess {
  root: string;
  grant: boolean;
}

/** Host directories one sandboxed harness spawn needs read-write. */
export interface TurnSandbox {
  cwd: string;
  outcomeDir: string;
  sessionDir: string;
  extraRw: readonly string[];
  records: RecordsAccess;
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
