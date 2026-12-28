/** The abort, response and no-progress tiers of one acpx prompt run. */

import {
  armRunDeadline,
  startRunWaitMeter,
  type RunWaitMeter,
} from "../../../core/run-budget.js";
import { DEFAULT_SILENCE_PROBE } from "../../silence-probe.js";
import type { TimeoutTier, TurnRequest } from "../../types.js";
import { SilenceProbe } from "./silence.js";
import type { PromptRunRequest } from "./types.js";

/** Consecutive unanswered no-progress fires that end the turn instead of waiting for abort. */
const UNANSWERED_SILENCE_FIRES = 3;

/** How long a reply ending in digits may still continue in another chunk. */
const REPLY_SETTLE_MS = 1_000;

/** What the tier bounds ask of the run that owns the child and its exit path. */
interface TierHooks {
  /** Whether the run is decided or its leader is gone: no tier may end it now. */
  ended(): boolean;
  /** Display name/id of the currently open tool call; absent when none is open. */
  openToolCall(): string | undefined;
  /** Whether an open tool call currently has a live subprocess. */
  hasLiveProcess(): boolean;
  /** Ends the run on a fired tier. */
  timeout(tier: TimeoutTier): void;
  /** Whether a fired tier may still report its deadline to the kernel. */
  mayReportDeadline(): boolean;
}

/** How long a delivered probe may stay unanswered. */
export function replyBoundMs(timeouts: TurnRequest["timeouts"]): number {
  return timeouts.responseMs > 0 ? timeouts.responseMs : timeouts.noProgressMs;
}

/** The abort, response and no-progress timers of one prompt run, and the deadline they report. */
export class AcpxTierBounds {
  private cancelResponse: (() => void) | undefined;
  private cancelNoProgress: (() => void) | undefined;
  private cancelAbort: (() => void) | undefined;
  private abortMeter: RunWaitMeter | undefined;
  private abortLimitMs = 0;
  private replySettleTimer: ReturnType<typeof setTimeout> | undefined;
  /** Unanswered no-progress fires since the last progress. */
  private silentFires = 0;
  /** The silence the timeout details name, once no-progress fired unanswered. */
  private silenceNote: string | undefined;
  /** Progress count; a fire whose window saw progress is not silent. */
  private progressCount = 0;
  /** When the last progress landed, for silence attribution. */
  private lastProgressAtMs = Date.now();
  private abortDeadlineMs = 0;
  /** The bound of the tier that ended the run, for timeout details. */
  private firedTimeoutMs: number | undefined;
  /** End of the wait the agent declared; until then silence is expected. */
  private quietUntilMs = 0;
  /** Whether a tool call was open at the last progress frame. */
  private toolOpen = false;

  constructor(
    private readonly hooks: TierHooks,
    private readonly timeouts: TurnRequest["timeouts"],
    private readonly onDeadline: TurnRequest["onDeadline"],
    private readonly probe: SilenceProbe,
    /** The agent answers a probe while a tool call runs. */
    private readonly answersDuringTools: boolean,
    private readonly waitsPath: string | undefined,
  ) {}

  /** The probe engagement the timeout details name, once no-progress fired. */
  get probeNote(): string | undefined {
    return this.silenceNote ?? this.probe.note;
  }

  /** The bound of the tier that fired, for timeout details. */
  get timeoutMs(): number | undefined {
    return this.firedTimeoutMs;
  }

  private fire(tier: TimeoutTier, boundMs: number): void {
    this.firedTimeoutMs = Math.round(boundMs);
    this.hooks.timeout(tier);
  }

  /** Arms the abort wall and records its deadline for the kernel report. */
  startAbortTier(): void {
    if (this.timeouts.abortMs <= 0) return;
    this.abortMeter = startRunWaitMeter(this.waitsPath);
    this.abortLimitMs = this.timeouts.abortMs;
    this.armAbort(this.abortLimitMs);
  }

  private armAbort(limitMs: number): void {
    this.abortLimitMs = limitMs;
    this.cancelAbort?.();
    if (!this.abortMeter) return;
    this.abortDeadlineMs = this.abortMeter.wallDeadlineMs(limitMs);
    this.cancelAbort = armRunDeadline(
      this.abortMeter,
      limitMs,
      () => this.fire("abort", limitMs),
      { unref: true },
    );
  }

  /**
   * Records one chunk of progress lines: the first output answers the prompt and spends
   * the response tier, and any progress restarts the silent-fire count. Provider retry
   * notices are not progress.
   */
  noteProgress(): void {
    // The cancel of an ended turn talks on the same stream; the stop keeps the note that ended it.
    if (this.hooks.ended()) return;
    this.cancelResponse?.();
    this.cancelResponse = undefined;
    this.progressCount += 1;
    this.silentFires = 0;
    this.silenceNote = undefined;
    this.lastProgressAtMs = Date.now();
    this.probe.noteFrame();
    const nowOpen = this.hooks.openToolCall() !== undefined;
    if (this.toolOpen && !nowOpen) this.startResponseTimer();
    this.toolOpen = nowOpen;
  }

  /** Agent text of the running turn; a declared wait moves both silence and abort bounds. */
  noteText(text: string): void {
    if (this.hooks.ended()) return;
    clearTimeout(this.replySettleTimer);
    this.applyDeclaredWait(this.probe.noteText(text));
    if (!this.probe.undecided) return;
    this.replySettleTimer = setTimeout(() => {
      if (!this.hooks.ended())
        this.applyDeclaredWait(this.probe.noteText("", true));
    }, REPLY_SETTLE_MS);
    this.replySettleTimer.unref?.();
  }

  /**
   * A declared `Silent N` wait: no no-progress fire within N, and the abort
   * tier moves to cover it, at most N past its own bound however often it is
   * declared.
   */
  private applyDeclaredWait(waitMs: number | undefined): void {
    if (waitMs === undefined) return;
    const now = Date.now();
    this.quietUntilMs = now + waitMs;
    if (this.abortMeter && this.abortLimitMs > 0) {
      const active = this.abortMeter.activeMs();
      const extended = Math.min(
        active + waitMs,
        this.timeouts.abortMs + waitMs,
      );
      if (extended > this.abortLimitMs) this.armAbort(extended);
    }
    this.reportDeadline();
    this.resetNoProgress();
  }

  /** Clears the tier timers; the run's exit-settle timer is its own. */
  clear(): void {
    this.cancelResponse?.();
    this.cancelNoProgress?.();
    this.cancelAbort?.();
    clearTimeout(this.replySettleTimer);
    this.cancelResponse = undefined;
    this.cancelNoProgress = undefined;
    this.cancelAbort = undefined;
  }

  public startResponseTimer = (): void => {
    const { responseMs } = this.timeouts;
    if (!responseMs || responseMs <= 0) return;
    this.cancelResponse?.();
    const meter = startRunWaitMeter(this.waitsPath);
    this.cancelResponse = armRunDeadline(
      meter,
      responseMs,
      () => this.fire("response", responseMs),
      { unref: true },
    );
  };

  public resetNoProgress = (
    waitMs: number = this.timeouts.noProgressMs,
  ): void => {
    if (!this.timeouts.noProgressMs || waitMs <= 0) return;
    this.cancelNoProgress?.();
    const meter = startRunWaitMeter(this.waitsPath);
    const limit = Math.max(waitMs, this.quietUntilMs - Date.now());
    this.cancelNoProgress = armRunDeadline(
      meter,
      limit,
      () => void this.onNoProgressTimer(),
      { unref: true },
    );
  };

  /**
   * Silence for a whole no-progress window. While an open tool call owns a
   * live subprocess, only the abort tier ends the turn (an agent that can
   * answer inside tools is still probed once so it may declare a longer wait).
   * Otherwise the agent is asked once through a steer unless a tool call is
   * open and it cannot answer during one. A delivered probe that sees no frame
   * within its bound ends the turn unless a tool call is open. Unanswered
   * silence ends the turn at the no-progress tier after consecutive fires.
   */
  private onNoProgressTimer = async (): Promise<void> => {
    if (this.hooks.ended() || this.probe.sending) return;
    if (this.quietUntilMs > Date.now()) {
      this.resetNoProgress();
      return;
    }
    // A reply ending in digits was held for a longer number that never came.
    const declared = this.probe.noteText("", true);
    if (declared !== undefined) {
      this.applyDeclaredWait(declared);
      return;
    }
    const tool = this.hooks.openToolCall();
    if (tool !== undefined && this.hooks.hasLiveProcess()) {
      await this.onLiveToolSilence(tool);
      return;
    }
    if (this.probe.awaitingReply && tool === undefined) {
      this.silenceNote = `probe delivered, no reply within ${replyBoundMs(this.timeouts)}ms`;
      this.reportDeadline();
      this.fire("no-progress", this.timeouts.noProgressMs);
      return;
    }
    if (tool !== undefined && !this.answersDuringTools) {
      this.onUnansweredSilence(
        tool,
        "unprobeable: the agent answers nothing while a tool runs",
      );
      return;
    }
    const progress = this.progressCount;
    if (!this.probe.awaitingReply) {
      const sent = await this.probe.send(tool ?? `silence ${progress}`);
      if (this.hooks.ended() || this.progressCount !== progress) return;
      if (sent === "delivered") {
        this.reportDeadline();
        this.resetNoProgress(replyBoundMs(this.timeouts));
        return;
      }
    }
    this.onUnansweredSilence(tool);
  };

  /** Keeps an open tool call with a live subprocess waiting until abort. */
  private async onLiveToolSilence(tool: string): Promise<void> {
    this.silentFires = 0;
    if (this.answersDuringTools && !this.probe.awaitingReply) {
      const progress = this.progressCount;
      const sent = await this.probe.send(tool);
      if (this.hooks.ended() || this.progressCount !== progress) return;
      if (sent === "delivered") {
        this.reportDeadline();
        this.resetNoProgress(replyBoundMs(this.timeouts));
        return;
      }
    }
    const seconds = Math.round((Date.now() - this.lastProgressAtMs) / 1000);
    this.silenceNote = `open tool ${tool} has a live process; last progress ${seconds}s ago`;
    this.reportDeadline();
    this.resetNoProgress();
  }

  /** Counts one fire nobody could answer and ends the turn at the bound. */
  private onUnansweredSilence(
    tool: string | undefined,
    reason = this.probe.note ?? "unprobeable",
  ): void {
    this.silentFires += 1;
    const seconds = Math.round((Date.now() - this.lastProgressAtMs) / 1000);
    this.silenceNote = [
      reason,
      `last progress ${seconds}s ago`,
      ...(tool === undefined
        ? []
        : [`open tool ${tool} silent ${this.silentFires} fire(s)`]),
    ].join("; ");
    this.reportDeadline();
    if (this.silentFires >= UNANSWERED_SILENCE_FIRES) {
      this.fire("no-progress", this.timeouts.noProgressMs);
      return;
    }
    this.resetNoProgress(
      this.probe.awaitingReply ? replyBoundMs(this.timeouts) : undefined,
    );
  }

  /**
   * Reports the abort deadline, probe note and any declared-wait allowance
   * (`declaredWait` when the abort bound was extended) so the kernel wall
   * yields to the adapter.
   */
  private reportDeadline(): void {
    if (this.abortLimitMs <= 0 || !this.abortMeter) return;
    if (!this.hooks.mayReportDeadline()) return;
    this.abortDeadlineMs = this.abortMeter.wallDeadlineMs(this.abortLimitMs);
    const declaredWait = this.abortLimitMs > this.timeouts.abortMs;
    this.onDeadline?.({
      deadlineMs: this.abortDeadlineMs,
      note: this.probeNote,
      ...(declaredWait ? { declaredWait: true as const } : {}),
    });
  }
}

/** The tiers of one prompt run, listening to its agent text and probing through `steer`. */
export function runTiers(
  request: PromptRunRequest,
  steer: ((text: string) => Promise<void>) | undefined,
  hooks: Omit<TierHooks, "openToolCall">,
): AcpxTierBounds {
  const { config, onDeadline, parser, silenceProbe, timeouts } = request;
  const tiers = new AcpxTierBounds(
    { ...hooks, openToolCall: () => parser.openToolCallName() },
    timeouts,
    onDeadline,
    new SilenceProbe(
      silenceProbe ?? DEFAULT_SILENCE_PROBE,
      steer,
      replyBoundMs(timeouts),
    ),
    config.answersDuringTools === true,
    request.waitsPath,
  );
  parser.onAgentText = (text) => tiers.noteText(text);
  return tiers;
}
