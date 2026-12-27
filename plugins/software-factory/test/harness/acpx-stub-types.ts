/** One acpx invocation: its argv and the prompt text it read on stdin. */
export interface AcpxInvocation {
  args: string[];
  prompt?: string;
}

export interface AcpxStub {
  binary: string;
  cleanup(): void;
  /** argv of every acpx invocation, in order. */
  invocations(): string[][];
  records(): AcpxInvocation[];
  /** Named sessions still open in the stub's state directory. */
  sessionNames(): string[];
  /** Sessions whose running prompt saw a `cancel` before it ended. */
  cancelledSessions(): string[];
  /** The pid of every acpx process the stub ran. */
  pids(): number[];
  /** Forgets a named record, like acpx's TTL or `sessions close`. */
  closeSession(name: string): void;
  /** Waits until the stub process has started, failing with a diagnostic. */
  waitForReady(): Promise<void>;
}

export interface AcpxStubModel {
  id: string;
  effort: string[];
}

interface AcpxStubBehavior {
  usage?: Record<string, number> | null;
  sessionUsage?: {
    input: number;
    output: number;
    cacheRead?: number;
    cacheWrite?: number;
  } | null;
  reply?: string;
  sessionInfoError?: {
    httpStatusCode?: number;
    message?: string;
    additionalDetails?: string;
    willRetry?: boolean;
  } | null;
}

export interface AcpxStubOptions {
  /** Prompt result usage frame; absent means the result carries none. */
  usage?: Record<string, number>;
  /**
   * Tokens one prompt adds to the stub session. When set, `/session` answers
   * The agent's cumulative report; absent leaves the command unimplemented.
   */
  sessionUsage?: {
    input: number;
    output: number;
    cacheRead?: number;
    cacheWrite?: number;
  };
  /** How `/session` answers: the cumulative report, or an ACP error. */
  sessionCommand?: "ok" | "fail";
  /** Tokens a successful `/compact` adds before the next usage read. */
  compactUsage?: {
    input: number;
    output: number;
    cacheRead?: number;
    cacheWrite?: number;
  };
  /** Banner text emitted as an earlier agent message before the reply. */
  banner?: string;
  /** Delay before a prompt turn's result frames, simulating a long turn. */
  promptDelayMs?: number;
  /** Forces the cleanup race gap: delay between the log append and owner record. */
  ownerRecordDelayMs?: number;
  /** ACP `usage_update` cost payload; absent means the update carries none. */
  cost?: { amount: number; currency: string };
  /** Refuses by default to simulate an unprobeable turn. */
  steer?: "accept" | "refuse";
  compactCommand?: string;
  /** Success with an ACP event, words alone, a bare end_turn, or a command error. */
  compact?: "bare" | "words" | "ok" | "nothing" | "fail";
  /** Models the stub agent advertises; absent keeps the old no-model behavior. */
  models?: AcpxStubModel[];
  /** Model used when the invocation carries no `--model`. */
  defaultModel?: string;
  /** Live effort option id; defaults to `effort`. */
  effortConfigId?: string;
  /** Stop reason on the prompt result; defaults to `end_turn`. */
  stopReason?: string;
  /** Exit code after the prompt's frames; defaults to 0. */
  promptExitCode?: number;
  /** Emit no prompt result frame, leaving the exit facts as the only evidence. */
  omitPromptResult?: boolean;
  /** Emit this ACP error frame after the prompt result. */
  errorAfterResult?: { code: number; message: string };
  /** Keep the process alive after the prompt result, so a wall timeout wins. */
  hangAfterResult?: boolean;
  /** Exit 130 directly on the prompt phase, like a child killed mid-turn. */
  sigintOnPrompt?: boolean;
  /** How `cancel -s` behaves: reaches the prompt, never returns, or fails. */
  cancel?: "ok" | "hang" | "fail";
  /** session_info_update adapter error frame emitted during prompt */
  sessionInfoError?: {
    httpStatusCode?: number;
    message?: string;
    additionalDetails?: string;
    willRetry?: boolean;
  };
  /** Per-model option overrides when invocation includes --model */
  modelBehaviors?: Record<string, AcpxStubBehavior>;
  /** Makes every `sessions new` fail with this ACP error message. */
  sessionsNewError?: string;
  /** Prompt-phase child writes its environment here as JSON; env-filter tests read it. */
  envFile?: string;
  /** Nested agent the stub spawns once per prompt, like acpx's sandbox adapter. */
  nestedAgent?: {
    binary: string;
    args?: string[];
    env?: Record<string, string>;
  };
}
