/** The three tier bounds of one prompt run: the abort deadline, the response bound and no-progress silence. */

import { onNoProgress } from "../../silence-probe.js";
import type { HarnessProbe } from "../../silence-probe-types.js";
import type { TimeoutTier, TurnRequest } from "../../types.js";

/** Consecutive unprobeable no-progress fires without progress that end the turn instead of waiting for abort. */
const UNPROBEABLE_SILENCE_FIRES = 3;

/** What the tier bounds ask of the run that owns the child and its exit path. */
interface TierHooks {
  /** Whether the run is decided or its leader is gone: no tier may end it now. */
  ended(): boolean;
  /** Whether a tool call is still open in the transcript. */
  hasOpenToolCall(): boolean;
  /** Display name/id of the currently open tool call, for timeout attribution; absent when the runner cannot name it. */
  openToolCall?(): string | undefined;
  /** Ends the run on a fired tier. */
  timeout(tier: TimeoutTier): void;
  /** Whether a fired tier may still report its deadline to the kernel. */
  mayReportDeadline(): boolean;
}

/** The abort, response and no-progress timers of one prompt run, and the deadline they report. */
export class AcpxTierBounds {
  private responseTimer: ReturnType<typeof setTimeout> | undefined;
  private noProgressTimer: ReturnType<typeof setTimeout> | undefined;
  private abortTimer: ReturnType<typeof setTimeout> | undefined;
  /** The probe engagement the timeout details name, once no-progress fired on the unprobeable session. */
  private probeEngagement: string | undefined;
  /** No-progress fires since the last progress. */
  private silentFires = 0;
  /** Progress count; a fire whose window saw progress is not silent. */
  private progressCount = 0;
  /** When the last progress landed, for silence attribution. */
  private lastProgressAtMs = Date.now();
  private abortDeadlineMs = 0;

  constructor(
    private readonly hooks: TierHooks,
    private readonly timeouts: TurnRequest["timeouts"],
    private readonly onDeadline: TurnRequest["onDeadline"],
  ) {}

  /** The probe engagement the timeout details name, once no-progress fired on the unprobeable session. */
  get probeNote(): string | undefined {
    return this.probeEngagement;
  }

  /** Arms the abort wall and records its deadline for the kernel report. */
  startAbortTier(): void {
    if (this.timeouts.abortMs <= 0) return;
    this.abortDeadlineMs = Date.now() + this.timeouts.abortMs;
    this.abortTimer = setTimeout(
      () => this.hooks.timeout("abort"),
      this.timeouts.abortMs,
    );
    this.abortTimer.unref?.();
  }

  /**
   * Records one chunk of progress lines: the first output answers the prompt and spends
   * the response tier, and any progress restarts the silent-fire count. Provider retry
   * notices are not progress.
   */
  noteProgress(): void {
    if (this.responseTimer) clearTimeout(this.responseTimer);
    this.responseTimer = undefined;
    this.progressCount += 1;
    this.silentFires = 0;
    this.lastProgressAtMs = Date.now();
  }

  /** Clears the tier timers; the run's exit-settle timer is its own. */
  clear(): void {
    if (this.responseTimer) clearTimeout(this.responseTimer);
    if (this.noProgressTimer) clearTimeout(this.noProgressTimer);
    if (this.abortTimer) clearTimeout(this.abortTimer);
    this.responseTimer = undefined;
    this.noProgressTimer = undefined;
    this.abortTimer = undefined;
  }

  public startResponseTimer = (): void => {
    const { responseMs } = this.timeouts;
    if (!responseMs || responseMs <= 0) return;
    if (this.responseTimer) clearTimeout(this.responseTimer);
    this.responseTimer = setTimeout(
      () => this.hooks.timeout("response"),
      responseMs,
    );
    this.responseTimer.unref?.();
  };

  public resetNoProgress = (
    waitMs: number = this.timeouts.noProgressMs,
  ): void => {
    if (!waitMs || waitMs <= 0) return;
    if (this.noProgressTimer) clearTimeout(this.noProgressTimer);
    this.noProgressTimer = setTimeout(
      () => void this.onNoProgressTimer(),
      waitMs,
    );
    this.noProgressTimer.unref?.();
  };

  /**
   * Mid-turn silence on acpx is unprobeable: a concurrent prompt is queued
   * until the tool ends. Each fire re-arms within the tier's bound, and
   * consecutive fires with no progress at all end the turn at the no-progress
   * tier, so the kernel walks to its fallback instead of waiting out the
   * abort wall. Any progress restarts the count. While a tool call is
   * open, silent fires count against the same bound: a dead tool hands off
   * at the no-progress tier in minutes instead of holding the seat until
   * abort (any progress restarts the count, so a tool still streaming
   * is undisturbed).
   */
  private onNoProgressTimer = async (): Promise<void> => {
    if (this.hooks.ended()) return;
    const probe: HarnessProbe = {
      canProbeNow: () => false,
      probe: async () => "unprobeable",
    };
    const progress = this.progressCount;
    const outcome = await onNoProgress(probe, this.timeouts);
    if (this.hooks.ended()) return;
    if ("abort" in outcome) {
      // Contractual: the policy never aborts today, but its word is final.
      this.probeEngagement = outcome.abort;
      this.reportDeadline();
      this.hooks.timeout("no-progress");
      return;
    }
    if (this.progressCount !== progress) return;
    this.probeEngagement ??=
      "unprobeable: no-progress silence, acpx never answers mid-turn";
    if (this.hooks.hasOpenToolCall()) {
      this.silentFires += 1;
      this.probeEngagement = `unprobeable: no-progress silence, acpx never answers mid-turn; last progress ${Math.round((Date.now() - this.lastProgressAtMs) / 1000)}s ago; open tool ${this.hooks.openToolCall?.() ?? "unknown"} silent ${this.silentFires} fire(s)`;
      this.reportDeadline();
      if (this.silentFires >= UNPROBEABLE_SILENCE_FIRES) {
        this.hooks.timeout("no-progress");
        return;
      }
      this.resetNoProgress(outcome.wait);
      return;
    }
    this.silentFires += 1;
    this.reportDeadline();
    if (this.silentFires >= UNPROBEABLE_SILENCE_FIRES) {
      this.hooks.timeout("no-progress");
      return;
    }
    this.resetNoProgress(outcome.wait);
  };

  /** Reports the abort deadline and probe note so the kernel wall yields to the adapter. */
  private reportDeadline(): void {
    if (this.abortDeadlineMs <= 0) return;
    if (!this.hooks.mayReportDeadline()) return;
    this.onDeadline?.({
      deadlineMs: this.abortDeadlineMs,
      note: this.probeEngagement,
    });
  }
}
