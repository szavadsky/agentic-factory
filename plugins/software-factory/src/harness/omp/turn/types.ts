/** The omp turn's public launch and finish shapes. */

import type {
  AdapterTurnResult,
  ModelRef,
  ServedUsage,
  TimeoutTier,
  TurnAttempt,
  TurnRequest,
  Usage,
} from "../../types.js";
import type { OmpPromptResult } from "../classify.js";
import type { OmpRpc } from "../rpc.js";
import type { OmpRuntime } from "../runtime.js";
import type { OmpStats } from "../usage.js";

export interface TurnLaunch {
  rpc?: OmpRpc;
  error?: unknown;
  attempts: TurnAttempt[];
  resumeDir: string;
  /** True when the launch lost its resumed session and retried fresh. */
  lostResume?: boolean;
}

export interface PromptExchange {
  promptResult: OmpPromptResult | undefined;
  promptFailed: Error | undefined;
}

/** Everything the turn learned once the prompt exchange is over. */
export interface OmpTurnFinish {
  runtime: OmpRuntime;
  req: TurnRequest;
  model: ModelRef;
  rpc: OmpRpc;
  baseline: OmpStats | undefined;
  startedAtMs: number;
  promptResult: OmpPromptResult | undefined;
  promptFailed: Error | undefined;
  abortReason: TimeoutTier | undefined;
  timeoutMs: number | undefined;
  probeNote: string | undefined;
  aborted: boolean;
  lastModelEventAtMs: number | undefined;
  retainedFrames: readonly unknown[];
  resume: string | undefined;
  resumeDir: string;
  attempts: TurnAttempt[];
}

export interface EndedUsage {
  served: ServedUsage[] | undefined;
  usage: Usage;
}

/** What the probe state machine needs from its turn: flags, timers and RPC. */
export interface SilenceProbeHost {
  timeouts(): TurnRequest["timeouts"];
  rpc(): OmpRpc | undefined;
  supportsSteering(): Promise<boolean>;
  settled(): boolean;
  yielded(): boolean;
  awaitingSettled(): boolean;
  resetNoProgress(waitMs?: number): void;
  abort(reason: TimeoutTier): void;
  extendAbort(waitMs: number): void;
  reportDeadline(note: string | undefined): void;
}

/** The launched RPC state, or the failure that ends the turn. */
export interface LaunchState {
  live: OmpRpc | undefined;
  baseline: OmpStats | undefined;
  resumeDir: string;
  attempts: TurnAttempt[];
  failure: AdapterTurnResult | undefined;
  /** True when the launch lost its resumed session and retried fresh. */
  lostResume: boolean;
}
