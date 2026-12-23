/** The omp turn run: launch, prompt, finish. */

import { HARNESS_YIELD_GRACE_MS } from "../../exit.js";
import { DEFAULT_SILENCE_PROBE } from "../../silence-probe.js";
import { settlementFailureResult } from "../../settlement.js";
import type {
  AdapterTurnResult,
  ModelRef,
  TimeoutTier,
  TurnAttempt,
  TurnRequest,
} from "../../types.js";
import { addUsage, reportsUsage, zeroUsage } from "../../usage.js";
import type { OmpRpc } from "../rpc.js";
import type { OmpRuntime } from "../runtime.js";
import type { OmpTurnOpaque } from "../types.js";
import { OMP_ID } from "../types.js";
import type { OmpStats } from "../usage.js";
import { textOfContent, usageFromMessage } from "../usage.js";
import { assertOmpSessionCwd, awaitPrompt, finishOmpTurn } from "./finish.js";
import {
  cancelledTurn,
  launchFailure,
  launchTurnRpc,
  liveAgents,
  turnArgs,
} from "./launch.js";
import { OmpTurnSilence } from "./silence.js";
import type { LaunchState } from "./types.js";

/** One omp turn's state: the RPC child, its timers and the prompt result. */
class OmpTurnRun {
  private readonly retainedFrames: any[] = [];
  private readonly abortSignal: Promise<void>;
  private abortResolve: (() => void) | undefined;
  private responseTimer: ReturnType<typeof setTimeout> | undefined;
  private noProgressTimer: ReturnType<typeof setTimeout> | undefined;
  private abortTimer: ReturnType<typeof setTimeout> | undefined;
  private yieldTimer: ReturnType<typeof setTimeout> | undefined;
  private yielded = false;
  // A prompt_result with sessionSettled false hands the bound to the
  // session_settled wait up to the wall; the yield grace must not kill it.
  private awaitingSettled = false;
  private abortReason: TimeoutTier | undefined;
  // Set by the kernel's AbortSignal (the wall bound fired): the child is
  // stopped and the turn reports `cancelled`, never `timeout`.
  private aborted = false;
  private rpc: OmpRpc | undefined;
  private attempts: TurnAttempt[] | undefined;
  private finished = false;
  private lastModelEventAtMs: number | undefined;
  private streamedUsage = zeroUsage();
  private readonly silence: OmpTurnSilence;
  private turnStartMs = 0;
  private abortDeadlineMs = 0;

  constructor(
    private readonly runtime: OmpRuntime,
    private readonly req: TurnRequest,
    private readonly model: ModelRef,
    private readonly dirs: ReturnType<OmpRuntime["dirs"]>,
    private readonly overlayPath: string,
    private readonly resume: string | undefined,
    private readonly extraArgs: string[],
  ) {
    this.silence = new OmpTurnSilence(
      {
        timeouts: () => this.req.timeouts,
        rpc: () => this.rpc,
        supportsSteering: () => this.runtime.supportsSteering(),
        settled: () => !!this.abortReason || this.finished || this.aborted,
        yielded: () => this.yielded,
        awaitingSettled: () => this.awaitingSettled,
        resetNoProgress: (waitMs) => this.resetNoProgress(waitMs),
        abort: (reason) => this.abort(reason),
        extendAbort: (waitMs) => this.extendAbort(waitMs),
        reportDeadline: (note) => this.reportDeadline(note),
      },
      req.silenceProbe ?? DEFAULT_SILENCE_PROBE,
    );
    this.abortSignal = new Promise<void>((resolve) => {
      this.abortResolve = resolve;
    });
  }

  public async run(): Promise<AdapterTurnResult> {
    this.req.signal?.addEventListener("abort", this.externalAbort, {
      once: true,
    });
    const state = await this.start();
    if (state.failure) return state.failure;
    const live = state.live;
    if (!live) throw new Error("omp launch reported no failure and no rpc");
    // The signal may have fired during the baseline stats request; the prompt
    // was never sent, so there is no result to keep.
    if (this.aborted) return await this.cancelBeforePrompt();
    // Usage for this turn starts when the prompt is sent. Cache hotness instead
    // follows the last streamed model frame: a long final request refreshes the
    // cache while it streams.
    const startedAtMs = Date.now();
    this.startResponseTimer();
    const prompt = state.lostResume
      ? (this.req.denovoPrompt?.() ?? this.req.prompt)
      : this.req.prompt;
    const { promptResult, promptFailed } = await awaitPrompt(
      live,
      this.abortSignal,
      this.req,
      prompt,
    );
    this.finished = true;
    this.clearTimers();
    this.clearSignal();
    return await this.result(state, startedAtMs, promptResult, promptFailed);
  }

  /** Launches the RPC child, or returns the failure result for this turn. */
  private async start(): Promise<LaunchState> {
    const launch = await launchTurnRpc(
      this.runtime,
      this.model,
      this.req,
      this.overlayPath,
      this.dirs,
      this.resume,
      this.extraArgs,
    );
    this.rpc = launch.rpc;
    this.attempts = launch.attempts;
    const state: LaunchState = {
      live: launch.rpc,
      baseline: undefined,
      resumeDir: launch.resumeDir,
      attempts: launch.attempts,
      failure: undefined,
      lostResume: launch.lostResume === true,
    };
    if (!launch.rpc) {
      this.clearTimers();
      this.clearSignal();
      state.failure = {
        stop: launchFailure(launch.error),
        text: "",
        usage: zeroUsage(),
        model: this.model,
        attempts: launch.attempts,
      };
      return state;
    }
    // The signal may have fired while the child was launching, when `rpc` was
    // still undefined: stop it now instead of running the turn.
    if (this.aborted) {
      state.failure = await this.cancelBeforePrompt();
      return state;
    }
    if (this.req.onLive) {
      const canSteerSession = await this.runtime.supportsSteering();
      this.req.onLive(liveAgents(launch.rpc, canSteerSession));
    }
    // Idle resets on every frame, including streamed deltas the RPC discards.
    launch.rpc.setOnFrame(this.onFrame);
    if (this.req.timeouts.abortMs > 0) {
      this.turnStartMs = Date.now();
      this.abortDeadlineMs = this.turnStartMs + this.req.timeouts.abortMs;
      this.abortTimer = setTimeout(
        () => this.abort("abort"),
        this.req.timeouts.abortMs,
      );
      this.abortTimer.unref?.();
    }
    this.resetNoProgress();
    state.baseline = await launch.rpc
      .request("get_session_stats", {}, 10_000)
      .then((frame) => frame.data as OmpStats)
      .catch(() => undefined);
    return state;
  }

  /** The turn result assembled from the launched state and prompt outcome. */
  private async result(
    state: LaunchState,
    startedAtMs: number,
    promptResult: Awaited<ReturnType<typeof awaitPrompt>>["promptResult"],
    promptFailed: Awaited<ReturnType<typeof awaitPrompt>>["promptFailed"],
  ): Promise<AdapterTurnResult> {
    return await finishOmpTurn({
      runtime: this.runtime,
      req: this.req,
      model: this.model,
      rpc: this.rpc!,
      baseline: state.baseline,
      startedAtMs,
      promptResult,
      promptFailed,
      abortReason: this.abortReason,
      probeNote: this.silence.note,
      timeoutMs:
        this.silence.abortTimeoutMs ??
        (this.abortReason === "response"
          ? this.req.timeouts.responseMs
          : this.abortReason === "no-progress"
            ? // The yield grace is the effective no-progress wait after an
              // agent_end; name its bound when the tier itself is disabled.
              this.req.timeouts.noProgressMs || HARNESS_YIELD_GRACE_MS
            : this.abortReason === "abort"
              ? this.req.timeouts.abortMs
              : undefined),
      aborted: this.aborted,
      lastModelEventAtMs: this.lastModelEventAtMs,
      retainedFrames: this.retainedFrames,
      resume: this.resume,
      resumeDir: state.resumeDir,
      attempts: state.attempts,
    });
  }

  /** Retains a bounded text-only tail of message_end frames for the transcript. */
  private readonly onFrame = (frame: any): void => {
    if (this.finished) return;
    // The first frame answers the prompt; the response tier is spent.
    if (this.responseTimer) {
      clearTimeout(this.responseTimer);
      this.responseTimer = undefined;
    }
    // Frame timestamps mark message creation, not completion. Receipt time is
    // the freshest evidence that the final request's cache is still hot.
    this.lastModelEventAtMs = Date.now();
    if (frame?.type === "prompt_result" && frame?.sessionSettled === false) {
      // A subarchitect child keeps the session open after the parent yields;
      // its session_settled wait owns the bound up to the wall, so a pending
      // yield grace must not kill it.
      this.awaitingSettled = true;
      this.cancelYieldGrace();
    } else if (frame?.type === "session_settled") {
      this.awaitingSettled = false;
    } else if (frame?.type === "agent_end") {
      // A yielded harness that never sends prompt_result must not idle until
      // the wall bound: `agent_end` starts the shared yield grace that ends
      // the turn even when later maintenance frames keep resetting the idle
      // clock.
      this.startYieldGrace();
    }
    this.silence.noteFrame(frame);
    if (this.silence.awaitingReply) this.silence.accumulateReply(frame);
    else this.resetNoProgress();
    // The model's first answer to the prompt proves it arrived; a request that
    // failed or was aborted before answering does not.
    if (
      (frame.type === "message_update" || frame.type === "message_end") &&
      frame.message?.role === "assistant" &&
      frame.message.stopReason !== "error" &&
      frame.message.stopReason !== "aborted"
    ) {
      this.req.onPromptDelivered?.();
    }
    if (frame.type !== "message_end") return;
    const message = frame.message ?? {};
    if (message.role === "assistant" && message.usage) {
      this.streamedUsage = addUsage(
        this.streamedUsage,
        usageFromMessage(message.usage),
      );
      if (reportsUsage(this.streamedUsage)) {
        this.req.onUsage?.(this.streamedUsage, this.model);
      }
    }
    const text = textOfContent(message.content);
    this.retainedFrames.push({
      type: "message_end",
      message: {
        role: message.role,
        usage: message.usage,
        stopReason: message.stopReason,
        content: text ? [{ type: "text", text }] : [],
      },
    });
    if (this.retainedFrames.length > 200) this.retainedFrames.shift();
  };

  private readonly externalAbort = (): void => {
    if (this.aborted || this.finished) return;
    this.aborted = true;
    this.abortResolve?.();
    this.rpc?.abort();
    void this.rpc?.terminate();
  };

  private abort(reason: TimeoutTier): void {
    if (this.abortReason || this.finished || this.aborted) return;
    this.abortReason = reason;
    this.abortResolve?.();
    this.rpc?.abort();
    void this.rpc?.terminate();
  }

  /** Starts the yield grace once; expiry ends the turn like an idle kill. */
  private startYieldGrace(): void {
    if (
      this.yielded ||
      this.finished ||
      this.aborted ||
      this.abortReason ||
      this.awaitingSettled
    )
      return;
    this.yielded = true;
    this.silence.clearReplyWait();
    this.yieldTimer = setTimeout(
      () => this.abort("no-progress"),
      HARNESS_YIELD_GRACE_MS,
    );
    this.yieldTimer.unref?.();
  }

  /** Drops a pending yield grace; the session_settled wait owns the bound now. */
  private cancelYieldGrace(): void {
    if (this.yieldTimer) clearTimeout(this.yieldTimer);
    this.yieldTimer = undefined;
    this.yielded = false;
  }

  private clearTimers(): void {
    if (this.responseTimer) clearTimeout(this.responseTimer);
    if (this.noProgressTimer) clearTimeout(this.noProgressTimer);
    if (this.abortTimer) clearTimeout(this.abortTimer);
    if (this.yieldTimer) clearTimeout(this.yieldTimer);
    this.responseTimer = undefined;
    this.noProgressTimer = undefined;
    this.abortTimer = undefined;
    this.yieldTimer = undefined;
  }

  private clearSignal(): void {
    this.req.signal?.removeEventListener("abort", this.externalAbort);
  }

  /** The response tier: no frame at all within responseMs of the prompt. */
  private startResponseTimer(): void {
    const { responseMs } = this.req.timeouts;
    if (!responseMs || responseMs <= 0) return;
    if (this.responseTimer) clearTimeout(this.responseTimer);
    this.responseTimer = setTimeout(() => this.abort("response"), responseMs);
    this.responseTimer.unref?.();
  }

  private resetNoProgress(
    waitMs: number = this.req.timeouts.noProgressMs,
  ): void {
    if (!waitMs || waitMs <= 0) return;
    if (this.noProgressTimer) clearTimeout(this.noProgressTimer);
    this.noProgressTimer = setTimeout(
      () => void this.silence.onNoProgressTimer(),
      waitMs,
    );
    this.noProgressTimer.unref?.();
  }

  /** Extends the abort deadline for a declared wait, at most until abort + N. */
  private extendAbort(waitMs: number): void {
    const { abortMs } = this.req.timeouts;
    if (!abortMs || abortMs <= 0 || this.abortDeadlineMs <= 0) return;
    if (this.abortReason || this.finished || this.aborted) return;
    const now = Date.now();
    const deadline = Math.min(
      now + waitMs,
      this.turnStartMs + abortMs + waitMs,
    );
    if (deadline <= this.abortDeadlineMs) return;
    this.abortDeadlineMs = deadline;
    if (this.abortTimer) clearTimeout(this.abortTimer);
    this.abortTimer = setTimeout(() => this.abort("abort"), deadline - now);
    this.abortTimer.unref?.();
    this.req.onDeadline?.({
      deadlineMs: this.abortDeadlineMs,
      note: this.silence.note,
    });
  }

  /** Reports the current abort deadline and probe note through the turn request. */
  private reportDeadline(note: string | undefined): void {
    if (this.abortDeadlineMs <= 0) return;
    if (this.abortReason || this.finished || this.aborted) {
      // A settled turn's note still rides its own stop; the kernel wall is done.
      return;
    }
    // Pass undefined through so the kernel keeps its last note when this
    // outcome carries none (an unprobed wait under abort).
    this.req.onDeadline?.({ deadlineMs: this.abortDeadlineMs, note });
  }

  private async cancelBeforePrompt(): Promise<AdapterTurnResult> {
    this.clearTimers();
    this.clearSignal();
    await this.rpc?.close(500);
    const result = cancelledTurn(this.req.session, this.model, this.attempts);
    const cleanup = this.rpc?.seamCleanupFailure();
    return cleanup === undefined
      ? result
      : settlementFailureResult(result, cleanup);
  }
}

/** One omp RPC process for one model from the fallback chain. */
export async function runOmpTurn(
  runtime: OmpRuntime,
  req: TurnRequest,
  requested: ModelRef,
): Promise<AdapterTurnResult> {
  const opaque = (req.opaque ?? {}) as OmpTurnOpaque;
  const model: ModelRef = {
    ...requested,
    effort: req.effort ?? requested.effort,
  };
  if (req.signal?.aborted) return cancelledTurn(req.session, model);

  const dirs = runtime.dirs();
  const overlayPath = await runtime.overlay(opaque);
  const extraArgs = turnArgs(runtime, req, opaque, dirs);
  assertOmpSessionCwd(req);
  const resume =
    req.session && req.session.harness === OMP_ID ? req.session.id : undefined;
  return await new OmpTurnRun(
    runtime,
    req,
    model,
    dirs,
    overlayPath,
    resume,
    extraArgs,
  ).run();
}
