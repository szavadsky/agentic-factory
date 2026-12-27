import type { SandboxCommand } from "../../core/os/index.js";
import type { RetryPolicy } from "../fallback.js";
import type { HarnessConfigFile } from "../local-config-types.js";
import type { CacheTtl, ModelRef, TimeoutTier, Usage } from "../types.js";
import type { CompactionVerdictPatterns } from "./compaction-types.js";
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
  /** How the harness words a compaction result, when it sends no ACP event (run-config `compaction.verdict`). */
  compactVerdict?: CompactionVerdictPatterns;
  /** The harness's own config files (run-config `config`). */
  config?: Readonly<Record<string, HarnessConfigFile>>;
  /** Factory state directory for rendered config files; defaults to the user's. */
  stateRoot?: string;
  /** Harness-agnostic artifact LSP config; absent while the run has LSP off. */
  lspConfig?: string;
  /** Harness-entry `options`: `args`/`env`/`envAppend`, validated then passed to the acpx child. */
  options?: Record<string, unknown>;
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

interface AcpxErrorData {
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
  /** Last status of the ACP compaction event, when the agent reported one. */
  compaction?: string;
  /** Context size the agent reported while answering the prompt: `last`, and `first` when it came before any tool call could have grown it. */
  contextTokens?: { first?: number; last: number };
}

/** One process the prompt depends on, found in acpx's own state. */
interface AcpxProcessFact {
  pid: number;
  /** Whether the pid was running at the sample. */
  alive: boolean;
}

/** The detached process serving the session's queue. */
export interface AcpxQueueOwnerFact extends AcpxProcessFact {
  /** The last heartbeat the owner wrote into its lock, ISO. */
  heartbeatAt?: string;
}

/** The agent process the session record names. */
export interface AcpxAgentFact extends AcpxProcessFact {
  /** When the session record says this agent started, ISO. */
  startedAt?: string;
}

/** The agent's last exit the session record carries. */
export interface AcpxAgentExit {
  code?: number;
  signal?: string;
  at?: string;
  reason?: string;
}

/**
 * The CLI, queue owner and agent behind one prompt at one instant. A dead
 * tree-kill leaves the owner's lock and the session record frozen, so their
 * liveness and heartbeat are what names the first death.
 */
export interface AcpxProcessSample {
  /** Sample time, ISO. */
  at: string;
  /** The spawned acpx CLI, the child whose exit the factory observes. */
  cliPid: number;
  queueOwner?: AcpxQueueOwnerFact;
  /** Why the queue owner cannot be named, e.g. "no lock". */
  queueOwnerNote?: string;
  agent?: AcpxAgentFact;
  agentExit?: AcpxAgentExit;
  /** Why the agent cannot be named, e.g. "no session record". */
  agentNote?: string;
}

/** One sample plus the record it read, so the exit sample need not rescan. */
export interface AcpxProcessSampleResult {
  sample: AcpxProcessSample;
  recordId?: string;
}

/** The prompt's processes when it started and when its exit was observed. */
export interface AcpxProcessTrace {
  start: AcpxProcessSample;
  end: AcpxProcessSample;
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
  key: string;
  message: string;
}

/** One prepared factory-owned acpx home for a raw agent argv. */
export interface PreparedRawAcpxHome {
  /** The factory-owned acpx home (the parent of `.acpx`). */
  home: string;
  /** The agent entry name acpx receives as its positional agent. */
  name: string;
  /** The prepared `<home>/.acpx/config.json` path. */
  configPath: string;
}

/** The resolved acpx agent route shared by every process of one turn or probe. */
export interface AcpxAgentRoute {
  /** Arguments selecting the agent in each acpx invocation. */
  selection: string[];
  /** Child env additions the route requires (`USERPROFILE` on Windows raw routes). */
  env: Record<string, string>;
  /** Factory-owned acpx home (the parent of `.acpx`) when the user's home is not used. */
  home?: string;
  /** True when the selection is acpx's positional agent subcommand. */
  positionalAgent: boolean;
}

/** Options for building the environment handed to an acpx child process. */
export interface AcpxChildEnvOptions {
  /** Whether this spawn is only probing the acpx binary, rather than running a turn. */
  probe?: boolean;
  /** Environment to derive the child's environment from; defaults to `process.env`. */
  baseEnv?: Record<string, string | undefined>;
  /** Fold env names case-insensitively (defaults to true on Windows). */
  caseInsensitive?: boolean;
  /** Route env additions that override inherited and explicit entries. */
  routeEnv?: Record<string, string>;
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
  /** Process facts at prompt start and exit; crash details name their liveness. */
  attribution?: AcpxProcessTrace;
}

/** What one probe command reported. */
export interface ProbeProcessResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  aborted: boolean;
}

/** The concrete model behind one of a harness's own names, or the names it does know. */
export type AliasResolution = { model: ModelRef } | { known: string[] };
