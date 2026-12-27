/** The acpx turn's public runtime shape and its internal turn state. */

import type { SandboxCommand } from "../../../core/os/index.js";
import type { ChildGroupClaim } from "../../../core/types.js";
import type { LocalConfig } from "../../local-config.js";
import type {
  AdapterTurnResult,
  CacheTtl,
  ModelRef,
  SessionRef,
  Stop,
  TimeoutTier,
  TurnAttempt,
  TurnRequest,
  Usage,
} from "../../types.js";
import type { AcpxRunConfig } from "../config.js";
import type {
  AcpxAgentRoute,
  AcpxCommand,
  AcpxProcessTrace,
  AcpxTurnSummary,
} from "../types.js";
import type { AcpxTranscriptParser } from "../transcript.js";
import type { AcpxSeam } from "./seam.js";

export interface AcpxRuntime {
  id: string;
  command: AcpxCommand;
  acpx: AcpxRunConfig;
  retention: CacheTtl;
  /** Caller-given session store; turn transcripts live here, never in a worktree. */
  sessionDir: string;
  /** Base sandbox profile; wrapped per turn via `turnSandbox`. */
  sandbox?: SandboxCommand;
  /** Kernel records root; every child masks it unless the turn grants the step read access. */
  recordsRoot?: string;
  /** Prompt child group claims by session name, for the liveness probe. */
  activePids?: Map<string, ChildGroupClaim>;
  /** The harness's own config files; absent when the entry declares none. */
  localConfig?: LocalConfig;
}

/** One prompt process to run: a turn's prompt or an adapter slash command. */
export interface PromptRunRequest {
  runtime: AcpxRuntime;
  config: AcpxRunConfig;
  args: string[];
  cwd: string;
  timeouts: TurnRequest["timeouts"];
  parser: AcpxTranscriptParser;
  /** Where the stdout stream is kept; absent keeps none. */
  transcriptPath?: string;
  signal?: AbortSignal;
  /** The turn's acpx session; absent for a slash command, which nothing steers or tracks. */
  sessionName?: string;
  sandbox?: SandboxCommand;
  onDeadline?: TurnRequest["onDeadline"];
  /** Written to the process's stdin. */
  prompt?: string;
  /** The turn's seam; absent runs and settles one of its own. */
  seam?: AcpxSeam;
  route?: AcpxAgentRoute;
  silenceProbe?: TurnRequest["silenceProbe"];
  onLive?: TurnRequest["onLive"];
}

/** The running turn a steer reaches and the seam its command joins. */
export interface SteerTarget {
  runtime: AcpxRuntime;
  config: AcpxRunConfig;
  route: AcpxAgentRoute;
  cwd: string;
  sessionName: string;
  seam: AcpxSeam;
  sandbox?: SandboxCommand;
  signal?: AbortSignal;
}

export interface SetupFailure {
  stop: Stop;
  /** acpx answered NO_SESSION: the named record is gone. */
  noSession: boolean;
}

export interface PromptProcessResult {
  code: number | null;
  signal: string | null;
  stderr: string;
  timedOut: boolean;
  /** The tier whose bound fired, when `timedOut`; named in the timeout stop. */
  timeoutTier?: TimeoutTier;
  /** The probe engagement the timeout details name, once no-progress fired; absent when the turn never went silent. */
  probeNote?: string;
  /** The kernel's AbortSignal fired; the child was killed, not reaped. */
  aborted: boolean;
  /** Local receipt time of the last non-empty stdout line; absent when none arrived. */
  lastEventAt?: string;
  /** Last stdout lines, scrubbed, for the evidence of an abnormal exit. */
  transcriptTail?: string[];
  /** Persisted stdout stream, once the process ran. */
  transcript?: string;
  /** First failure opening or writing the transcript; the caller raises it. */
  transcriptError?: Error;
  /** The owned seam's failed settlement; the caller raises it with the result it decided. */
  settlementError?: Error;
  /** The CLI, queue-owner and agent at prompt start and exit, when the prompt ran under a named session. */
  attribution?: AcpxProcessTrace;
}

/** Whether one attempt finished the turn or must retry de novo. */
export type AttemptOutcome =
  { retry: true } | { retry: false; result: AdapterTurnResult };

/** Per-turn values every phase reads: the adapter, config, request and names. */
export interface AcpxTurnContext {
  runtime: AcpxRuntime;
  config: AcpxRunConfig;
  req: TurnRequest;
  model: ModelRef;
  wire: { id: string; effort?: string };
  globals: string[];
  route: AcpxAgentRoute;
  selection: string[];
  resume: string | undefined;
  name: string;
  attempts: TurnAttempt[];
  sandbox?: SandboxCommand;
}

export interface UsageMeasurement {
  usage: Usage;
  storedSession: SessionRef | undefined;
  usageMeasured: boolean;
}

export interface PromptPhase {
  processResult: PromptProcessResult;
  summary: AcpxTurnSummary;
  lost: boolean;
}

/** A prompt run whose turn may need cancelling before its kill. */
export interface CancelRequest {
  runtime: AcpxRuntime;
  config: AcpxRunConfig;
  route?: AcpxAgentRoute;
  cwd: string;
  sessionName?: string;
  /** Whether the prompt reached its process. */
  delivered: boolean;
  seam: AcpxSeam;
  sandbox?: SandboxCommand;
  /** Resolves once the prompt process has exited. */
  promptExited: Promise<void>;
}

export interface CancelStage {
  /** The cancel command is gone; the seam must not end before this. */
  commandEnded: Promise<unknown>;
  /** The kill may proceed. Never rejects. */
  done: Promise<void>;
}
