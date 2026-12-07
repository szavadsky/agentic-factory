import type { SandboxCommand } from "../../core/os/index.js";
import type { RetryPolicy } from "../fallback.js";
import type { CacheTtl, TimeoutTier, Usage } from "../types.js";
import type { AcpxConfig } from "./config.js";

export interface AcpxHarnessOptions {
  /** Harness id: a run-config name bound to the acpx adapter. */
  id: string;
  /** Caller-given session store; turn transcripts live here, never in a worktree. */
  sessionDir: string;
  /** Explicit acpx executable (tests and `harnesses.<id>.binary`); defaults to PATH, then `bunx acpx`. */
  binary?: string;
  /** Run-config `acpx` block; a per-turn opaque overrides it. */
  acpx: AcpxConfig;
  /** Slash command that compacts a session (run-config `compaction.command`); absent is `/compact`. */
  compactCommand?: string;
  /** Harness-entry `options`: `args`/`env`, validated then passed to the acpx child. */
  options?: Record<string, unknown>;
  /** Run-config names this harness's children may inherit on top of the base set. */
  envAllowlist?: readonly string[];
  /** Base sandbox profile; wrapped per turn via `turnSandbox`. */
  sandbox?: SandboxCommand;
  /** Kernel records root; every child masks it unless the turn grants the step read access. */
  recordsRoot?: string;
  retry?: Partial<RetryPolicy>;
  /** Provider cache TTL from `sessions.retention`; stamps every session this adapter returns. No default. */
  retention: CacheTtl;
}

/** Executable plus leading args; `bunx` needs `acpx` before the CLI arguments. */
export interface AcpxCommand {
  binary: string;
  prefix: string[];
}

export interface AcpxErrorData {
  acpxCode?: string;
  detailCode?: string;
  origin?: string;
  errorName?: string;
  service?: string;
  details?: string;
  [key: string]: unknown;
}

export interface AcpxError {
  code?: number;
  message?: string;
  data?: AcpxErrorData;
}

/** Result of parsing one acpx `--format json` transcript. */
export interface AcpxTurnSummary {
  /** Last contiguous agent text message; a startup banner is an earlier one. */
  text: string;
  usage: Usage;
  stopReason?: string;
  sessionId?: string;
  errors: AcpxError[];
  /** Adapter error metadata extracted from session_info_update, e.g. _meta.<agent>.error. */
  adapterError?: AcpxError;
}

/** One slash command's parsed transcript plus the process facts behind it. */
export interface AcpxCommandResult {
  /** Parsed `--format json` transcript; `errors` carries the ACP error frames. */
  summary: AcpxTurnSummary;
  code: number | null;
  signal: string | null;
  timedOut: boolean;
  aborted: boolean;
  stderr: string;
}

/** One malformed harness-entry option and the message pre-flight reports for it. */
export interface AcpxOptionProblem {
  key: "args" | "env";
  message: string;
}

/** The facts one acpx turn's stop is classified from. */
export interface AcpxTurnClassificationInput {
  summary: AcpxTurnSummary;
  code: number | null;
  signal: string | null;
  timedOut: boolean;
  /** The tier whose bound fired the timeout; named in the timeout stop. */
  timeoutTier?: TimeoutTier;
  /** The fired tier's bound in ms. */
  timeoutMs?: number;
  /** The probe engagement the timeout details name, when no-progress fired before the end. */
  probeNote?: string;
  /** Raw stderr; only reached when stdout carried no error frame. */
  stderr?: string;
  /** Last stdout lines, kept as evidence of what the turn was doing when it died. */
  transcriptTail?: string[];
}
