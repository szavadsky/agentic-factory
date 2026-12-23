import type { SandboxCommand } from "../../core/os/index.js";
import type { RetryPolicy } from "../fallback.js";
import type { CacheTtl, ModelRef, TimeoutTier, Usage } from "../types.js";

/** Directories the runtime keeps for one launch: sessions, prompts and their base. */
export interface OmpDirs {
  base: string;
  sessions: string;
  prompts: string;
}

/** The overlay written for a turn: cache retention plus the entry's opaque options. */
export interface OmpOverlayOptions {
  /** Cheap model every spawned subagent must run on. */
  subagentModel?: string;
  /** Provider cache lifetime from `sessions.retention`. */
  retention: CacheTtl;
  /**
   * Harness-entry `options`: omp config keys, passed through untouched. The
   * shipped run config carries the unattended policy (memory/auto-learn off,
   * approval, disabled providers, retry); the adapter adds only runtime facts.
   */
  options?: Record<string, unknown>;
}

/** Raw usage omp reports on an assistant message (`message_end.message.usage`). */
export interface OmpMessageUsage {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  reasoningTokens?: number;
  cost?: { total?: number } | number;
}

interface OmpTokens {
  input?: number;
  output?: number;
  reasoning?: number;
  cacheRead?: number;
  cacheWrite?: number;
  total?: number;
}

export interface OmpStats {
  sessionId?: string;
  sessionFile?: string;
  tokens?: OmpTokens;
  cost?: number;
}

/** The frame-summed usage and last assistant facts of one turn. */
export interface OmpFrameSummary {
  /** Usage summed from `message_end` frames (fallback when session stats are unavailable). */
  usage: Usage;
  lastAssistantStopReason?: string;
  assistantText?: string;
}

/** Everything one turn's usage is computed from. */
export interface OmpTurnUsage {
  /** Session stats before the prompt; absent when the RPC query failed. */
  before?: OmpStats;
  /** Session stats after the prompt; absent when the RPC query failed. */
  after?: OmpStats;
  /** Frame-sum usage, used when either stats snapshot is missing. */
  fallback: Usage;
  /** Parent session file; child transcripts live beside it. */
  sessionFile?: string;
  /** Epoch ms at which the prompt was sent; earlier child messages belong to an earlier turn. */
  sinceMs: number;
}

/** Error object omp attaches to `prompt_result.status === "error"`. */
export interface OmpPromptError {
  message?: string;
  provider?: string;
  model?: string;
  httpStatus?: number;
  retryable?: boolean;
  code?: string;
}

/** The `prompt_result` frame's data; only the fields the turn reads. */
export interface OmpPromptResult {
  /** Terminal status omp reports for the prompt. */
  status?: "completed" | "error" | "aborted";
  /** Error object omp attaches when `status` is "error". */
  error?: OmpPromptError;
  /** A subarchitect child keeps its session open after the prompt settles. */
  sessionSettled?: boolean;
}

/** What omp's own process log says about one process that died abnormally. */
export interface OmpLogEvidence {
  /** The process log the lines came from. */
  path: string;
  /** The last `level=error|fatal` lines, oldest first. */
  errors: string[];
}

/** How omp's process ended, when it died before a `prompt_result`. */
export interface OmpTurnFailure {
  /** Child process exit code, when omp died before a prompt_result. */
  code?: number | null;
  /** Child process exit signal, when omp died before a prompt_result. */
  signal?: string | null;
  stderr?: string;
  /** Error lines from omp's own process log, when it died without a prompt_result. */
  log?: OmpLogEvidence;
  /** An RPC wait (ready, prompt frame, settle) hit its bound; not a turn tier. */
  timedOut?: boolean;
  /** The RPC wait that timed out, e.g. "ready". */
  timeoutLabel?: string;
  /** The RPC wait's bound in ms, when the thrower knew it. */
  timeoutMs?: number;
  /** A stdout line that was not an RPC frame, as the fault described it. */
  protocol?: string;
}

/** Fields one omp turn's stop is classified from. */
export interface OmpTurnOutcomeInput {
  abortReason?: TimeoutTier;
  /** The fired tier's bound in ms; the timeout details name the tier and bound. */
  timeoutMs?: number;
  /** The silence-probe engagement the timeout details name, when the no-progress policy engaged. */
  probeNote?: string;
  failure?: OmpTurnFailure;
  promptResult?: OmpPromptResult;
  lastStopReason?: string;
  usage?: Usage;
  text?: string;
}

/** Options one `omp --mode rpc` process is launched with. */
export interface OmpRpcOptions {
  binary: string;
  args: string[];
  cwd: string;
  /** Per-spawn sandbox wrapper; absent runs unwrapped. */
  sandbox?: SandboxCommand;
  /** Called for every retained frame; used for idle timers and usage fallback. */
  onFrame?: (frame: any) => void;
  maxStderrBytes?: number;
}

/** Harness configuration carried through `TurnRequest.opaque`. */
export interface OmpTurnOpaque {
  tools?: string[];
  subagentModel?: ModelRef | string;
  addDirs?: string[];
  overlayExtra?: Record<string, unknown>;
  /**
   * Transient agent definitions for this launch: each markdown is written to a
   * content-addressed extension package's `agents/` root and the package is
   * passed with `-e`, so the worktree and the global config stay untouched.
   */
  agents?: { name: string; markdown: string }[];
}

export interface OmpHarnessOptions {
  /** Run-config `harnesses.omp.binary`; defaults to PATH, then the bare `omp`. */
  binary?: string;
  /** Caller-given session store; sessions and overlays live here, never in a worktree. */
  sessionDir: string;
  /** Cheap model for subagents spawned inside a turn. */
  subagentModel?: ModelRef | string;
  /** Provider cache TTL from `sessions.retention`; no default. */
  retention: CacheTtl;
  retry?: Partial<RetryPolicy>;
  /** Harness-entry `options`: omp overlay keys, passed through untouched. */
  options?: Record<string, unknown>;
  /** Base sandbox profile; wrapped per turn via `turnSandbox`. */
  sandbox?: SandboxCommand;
  /** Kernel records root masked from every child unless the turn grants it. */
  recordsRoot?: string;
  readyTimeoutMs?: number;
  /**
   * Harness-agnostic artifact LSP config generated into the goal folder. When
   * set, each turn installs its omp form into the turn cwd and omp runs
   * without `--no-lsp`; absent keeps LSP off.
   */
  lspConfig?: string;
}

/** Factory ready under parallel load peaked at 36.3s vs 8.3s quiet, breaching the old 30s; 60s gives ~65% headroom (omp-ready-spike). */
export const DEFAULT_READY_TIMEOUT_MS = 60_000;

export const OMP_ID = "omp";

/** One `omp models --json` row the probe reads. */
export interface OmpModelEntry {
  provider?: string;
  id?: string;
  selector?: string;
  thinking?: unknown;
}

/** Whether a catalog row is the configured model id, by selector, provider/id or id. */
export function matchesOmpModel(entry: OmpModelEntry, id: string): boolean {
  return (
    entry.selector === id ||
    `${entry.provider}/${entry.id}` === id ||
    entry.id === id
  );
}

/**
 * Whether a model id is an omp role/chain alias (`@free`) rather than a
 * catalogue selector. Aliases resolve inside omp's own chain: `models --json`
 * carries no entry for them, so an alias probed through the CLI reports the
 * union of every catalogued thinking list plus `auto`, the CLI-enum level no
 * model list carries.
 */
export function isOmpAlias(modelId: string): boolean {
  return modelId.startsWith("@");
}

/**
 * Built-ins an unattended factory turn may use. `task` is omitted: its
 * in-session workers run on a quota pool the factory cannot see or latch, so a
 * turn enables them only by naming `task` in its opaque `tools`.
 */
export const DEFAULT_TOOLS = ["read", "bash", "edit", "write", "glob", "grep"];

export function selectorOf(
  model: ModelRef | string | undefined,
): string | undefined {
  if (!model) return undefined;
  return typeof model === "string"
    ? model
    : `${model.id}${model.effort ? `:${model.effort}` : ""}`;
}
