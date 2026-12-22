/** The omp turn's no-progress probe state machine: tools, replies and waits. */

import { onNoProgress, silentWaitMs } from "../../silence-probe.js";
import type {
  HarnessProbe,
  SilenceProbeExchange,
  SilenceProbeOutcome,
} from "../../silence-probe-types.js";
import type { SilenceProbeHost } from "./types.js";
import { textOfContent } from "../usage.js";

/** The probe key when no tool is open: one probe per silence episode, like one per tool. */
const NO_TOOL_KEY = "<no-tool>";

/**
 * Consecutive silent no-progress fires against one still-open tool that end
 * the turn at the no-progress tier, so a dead tool hands off in minutes
 * instead of holding the seat until abort; explicit `Silent N` waits never count.
 */
const OPEN_TOOL_SILENCE_FIRES = 3;

/** A delivered probe's reply wait: its bound, the text so far, and the tool open at delivery. */
interface PendingReply {
  boundMs: number;
  text: string;
  live: string;
  frames: number;
  toolKey: string | undefined;
  silentFires?: number;
}

/**
 * The incremental text one streamed `message_update` carries: the `text_delta`
 * event when present, else the legacy incremental shapes. Undefined when the
 * frame carries only a cumulative snapshot (or nothing at all).
 */
function updateDeltaText(frame: any): string | undefined {
  const event = frame?.assistantMessageEvent;
  if (event?.type === "text_delta" && typeof event.delta === "string") {
    return event.delta;
  }
  if (typeof frame?.text === "string") {
    return frame.text;
  }
  const delta = frame?.delta ?? frame?.update;
  if (typeof delta?.text === "string") {
    return delta.text;
  }
  return undefined;
}

/**
 * One turn's silence probe: the in-flight tool key, the pending reply and the
 * note the timeout details name. The turn owns the timers; this owns the
 * policy state behind `SilenceProbeHost`.
 */
export class OmpTurnSilence {
  private steerCapable: boolean | undefined;
  private toolSeq = 0;
  private openToolKey: string | undefined;
  private probedKey: string | undefined;
  private pendingReply: PendingReply | undefined;
  /** Frames dispatched since the in-flight probe steer was sent, with the open tool after each; undefined when none is. */
  private framesSinceSteer:
    | Array<{ frame: any; openToolKey: string | undefined }>
    | undefined;
  /** Tool open at steer delivery (updated to the ack's position when ack was dispatched via noteFrame). */
  private toolKeyAtAck: string | undefined;
  private probeInFlight = false;
  private lastDelivery: "delivered" | "unprobeable" | undefined;
  private replyNote: string | undefined;
  private replyTimeoutMs: number | undefined;
  private droppedByYield = false;
  /** Silent fires counted against the currently open tool; reset when it closes, a new one opens, or an explicit Silent wait applies. */
  private openToolSilentFires = 0;

  constructor(
    private readonly host: SilenceProbeHost,
    private readonly exchange: SilenceProbeExchange,
  ) {}

  /** Whether a probe reply is being awaited; its timer owns the bound meanwhile. */
  get awaitingReply(): boolean {
    return this.pendingReply !== undefined;
  }

  /** The probe engagement the timeout details name, when the policy engaged. */
  get note(): string | undefined {
    return this.replyNote;
  }

  /** The reply wait's bound, naming the no-reply abort instead of the tier's. */
  get abortTimeoutMs(): number | undefined {
    return this.replyTimeoutMs;
  }

  /** Sees every frame first: tracks the open tool and keeps a probe's early frames. */
  noteFrame(frame: any): void {
    if (frame?.type === "tool_execution_start") {
      this.openToolSilentFires = 0;
      this.toolSeq += 1;
      const id =
        frame?.toolCallId ?? frame?.callId ?? frame?.toolId ?? frame?.id;
      this.openToolKey =
        typeof id === "string" || typeof id === "number"
          ? `tool:${id}#${this.toolSeq}`
          : `tool#${this.toolSeq}`;
    } else if (frame?.type === "tool_execution_end") {
      this.openToolSilentFires = 0;
      this.openToolKey = undefined;
    }
    this.framesSinceSteer?.push({ frame, openToolKey: this.openToolKey });
  }

  /**
   * Folds a frame's text into the pending probe reply; a `Silent N` match
   * waits N at once instead of holding the reply bound.
   */
  accumulateReply(frame: any): void {
    const pending = this.pendingReply;
    if (!pending) return;
    if (frame?.type === "tool_execution_end" && pending.toolKey !== undefined) {
      // The tool open at delivery returned: its frames are not reply traffic.
      pending.toolKey = undefined;
      pending.frames = 0;
      this.host.resetNoProgress(pending.boundMs);
      return;
    }
    pending.frames += 1;
    if (frame?.type === "message_end") {
      pending.text += textOfContent(frame?.message?.content);
      pending.live = "";
      const minutes = this.exchange.parseMinutes(pending.text);
      if (minutes !== undefined) this.applySilentWait(minutes);
      return;
    }
    if (frame?.type === "message_update") {
      const delta = updateDeltaText(frame);
      if (delta !== undefined) {
        pending.live += delta;
      } else {
        const snapshot = textOfContent(
          frame?.message?.content ?? frame?.content,
        );
        if (snapshot) pending.live = snapshot;
      }
      const candidate = pending.text + pending.live;
      if (/\d$/.test(candidate.trim())) return;
      const minutes = this.exchange.parseMinutes(candidate);
      if (minutes !== undefined) this.applySilentWait(minutes);
    }
  }

  /**
   * Drops a pending reply wait; the yield grace owns the end now. A delivered
   * probe's note is restored first, so a post-yield `Silent` reply processed
   * before the yield frame cannot rename the stop.
   */
  clearReplyWait(): void {
    this.droppedByYield = true;
    this.pendingReply = undefined;
    if (this.lastDelivery === "delivered") {
      this.replyNote = "probe delivered, awaiting reply";
      this.host.reportDeadline(this.replyNote);
    }
  }

  /**
   * A declared `Silent N` wait: N without a no-progress fire, the abort tier
   * extended to at most abort + N.
   */
  private applySilentWait(minutes: number): void {
    this.openToolSilentFires = 0;
    const waitMs = silentWaitMs(minutes);
    this.pendingReply = undefined;
    this.replyNote = `reply Silent ${minutes}min`;
    this.host.extendAbort(waitMs);
    this.host.resetNoProgress(waitMs);
  }

  /**
   * Whether a probe sent now could be answered: steer-capable, unsettled,
   * and this tool unprobed. Each probe backgrounds the tool, so a tool gets
   * at most one.
   */
  private canProbeNow(): boolean {
    if (!this.steerCapable) return false;
    if (this.host.settled() || this.host.awaitingSettled()) return false;
    return this.probedKey !== (this.openToolKey ?? NO_TOOL_KEY);
  }

  /** Sends the probe over the RPC steer; anything but an ack is unprobeable, never fatal. */
  private async sendProbe(text: string): Promise<"delivered" | "unprobeable"> {
    const rpc = this.host.rpc();
    if (!rpc) return "unprobeable";
    try {
      this.framesSinceSteer = [];
      this.toolKeyAtAck = this.openToolKey;
      const ack = await rpc.request("steer", { message: text }, 10_000);
      if (!ack?.success) return "unprobeable";
      // The reply or a tool close can share the ack's stdout chunk, dispatched
      // before this continuation and before the reply wait opens: keep the open
      // tool as of the ack and replay only what follows it.
      const ackIndex = this.framesSinceSteer.findIndex(
        (entry) => entry.frame === ack,
      );
      if (ackIndex >= 0) {
        this.toolKeyAtAck = this.framesSinceSteer[ackIndex]?.openToolKey;
      }
      this.framesSinceSteer.splice(0, ackIndex + 1);
      return "delivered";
    } catch {
      return "unprobeable";
    }
  }

  /**
   * The no-progress decision: a yielded session ends the legacy way, a reply
   * deadline settles the probe, otherwise the shared policy probes or waits
   * under abort. A probe in flight answers once; the abort tier bounds every
   * path below.
   */
  async onNoProgressTimer(): Promise<void> {
    if (this.host.settled()) return;
    if (this.host.yielded()) {
      this.host.abort("no-progress");
      return;
    }
    if (this.probeInFlight) return;
    if (this.pendingReply) {
      this.onReplyDeadline(this.pendingReply);
      return;
    }
    this.probeInFlight = true;
    try {
      if (this.steerCapable === undefined) {
        // Unknown capability counts as unprobeable.
        this.steerCapable = await this.host
          .supportsSteering()
          .catch(() => false);
      }
      this.lastDelivery = undefined;
      const probe: HarnessProbe = {
        canProbeNow: () => this.canProbeNow(),
        probe: async (text) => {
          const delivery = await this.sendProbe(text);
          this.lastDelivery = delivery;
          return delivery;
        },
      };
      const outcome = await onNoProgress(probe, this.host.timeouts(), {
        text: this.exchange.text,
      });
      if (this.host.settled()) return;
      this.applyOutcome(outcome);
    } finally {
      this.probeInFlight = false;
      this.framesSinceSteer = undefined;
      this.toolKeyAtAck = undefined;
    }
  }

  /** Applies the policy outcome: a delivered probe awaits its reply, anything else waits on. */
  private applyOutcome(outcome: SilenceProbeOutcome): void {
    if ("abort" in outcome) {
      // Contractual: the policy never aborts today, but its word is final.
      this.replyNote = outcome.abort;
      this.replyTimeoutMs = this.host.timeouts().noProgressMs;
      this.host.reportDeadline(this.replyNote);
      this.host.abort("no-progress");
      return;
    }
    if (this.lastDelivery === "delivered") {
      this.probedKey = this.toolKeyAtAck ?? NO_TOOL_KEY;
      if (!this.droppedByYield) {
        this.pendingReply = {
          boundMs: outcome.wait,
          text: "",
          live: "",
          frames: 0,
          toolKey: this.toolKeyAtAck,
        };
      }
      this.replyNote = "probe delivered, awaiting reply";
      this.host.reportDeadline(this.replyNote);
      this.host.resetNoProgress(outcome.wait);
      for (const entry of this.framesSinceSteer ?? []) {
        this.accumulateReply(entry.frame);
      }
      return;
    }
    if (this.lastDelivery !== undefined) {
      this.probedKey = this.openToolKey ?? NO_TOOL_KEY;
    }
    if (this.lastDelivery === "unprobeable") {
      this.replyNote ??= "unprobeable: steer not acknowledged";
    } else if (!this.steerCapable) {
      this.replyNote ??= "unprobeable: steer unsupported";
    }
    if (this.openToolKey !== undefined) {
      this.openToolSilentFires += 1;
      if (this.openToolSilentFires >= OPEN_TOOL_SILENCE_FIRES) {
        this.replyNote = `${this.replyNote ?? "unprobeable"}; open tool ${this.openToolKey} silent ${this.openToolSilentFires} fire(s)`;
        this.host.reportDeadline(this.replyNote);
        this.host.abort("no-progress");
        return;
      }
    }
    this.host.reportDeadline(this.replyNote);
    this.host.resetNoProgress(outcome.wait);
  }

  /**
   * Settles a delivered probe's reply wait: `Silent N` waits N, silence
   * aborts, anything else waits another no-progress round without re-probing.
   * While the tool open at delivery is still open, total silence defers up to OPEN_TOOL_SILENCE_FIRES reply windows; beyond that the dead tool ends the turn at the no-progress tier instead of holding the seat until abort.
   */
  private onReplyDeadline(pending: PendingReply): void {
    this.pendingReply = undefined;
    const minutes = this.exchange.parseMinutes(pending.text + pending.live);
    if (minutes !== undefined) {
      this.applySilentWait(minutes);
      return;
    }
    const silent =
      !(pending.text + pending.live).trim() && pending.frames === 0;
    if (
      silent &&
      pending.toolKey !== undefined &&
      this.openToolKey === pending.toolKey
    ) {
      pending.silentFires = (pending.silentFires ?? 0) + 1;
      if (pending.silentFires >= OPEN_TOOL_SILENCE_FIRES) {
        this.replyNote = `probe delivered, no reply within ${pending.boundMs}ms; open tool ${pending.toolKey} silent ${pending.silentFires} fire(s)`;
        this.replyTimeoutMs = pending.boundMs;
        this.host.reportDeadline(this.replyNote);
        this.host.abort("no-progress");
        return;
      }
      this.pendingReply = pending;
      this.host.resetNoProgress(pending.boundMs);
      return;
    }
    // Wire traffic is progress: only total silence aborts for no reply.
    if ((pending.text + pending.live).trim() || pending.frames > 0) {
      this.replyNote = "probe reply unparsed";
      this.host.reportDeadline(this.replyNote);
      this.host.resetNoProgress();
      return;
    }
    this.replyNote = `probe delivered, no reply within ${pending.boundMs}ms`;
    this.replyTimeoutMs = pending.boundMs;
    this.host.reportDeadline(this.replyNote);
    this.host.abort("no-progress");
  }
}
