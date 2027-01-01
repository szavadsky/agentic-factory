/**
 * The silence probe of one running turn: what was asked, what the agent has
 * said since, and how long it declared to be waiting. The tier timers own the
 * clock; this owns the exchange.
 */

import { errorMessage } from "../../../core/text.js";
import { silentWaitMs } from "../../silence-probe.js";
import type { SilenceProbeExchange } from "../../silence-probe-types.js";

/** Reply text kept while looking for the declared wait. */
const MAX_REPLY_CHARS = 4_000;

/** Whether a probe reached the agent; a silence already probed is not asked again. */
type ProbeSend = "delivered" | "unprobeable" | "already-probed";

export class SilenceProbe {
  private state: "idle" | "sending" | "awaiting" = "idle";
  /** The silence already probed: one probe per open tool, else per episode. */
  private probedKey: string | undefined;
  /** Agent text since the last probe was sent; undefined while none is looked for. */
  private reply: string | undefined;
  private engagement: string | undefined;
  /** When agent text stops counting as the reply: one reply bound after the first frame. */
  private replyClosesAtMs = Number.POSITIVE_INFINITY;

  constructor(
    /** Absent when the request carries no probe. */
    private readonly exchange: SilenceProbeExchange | undefined,
    /** Adds text to the running turn; absent when the run has no session to steer. */
    private readonly steer: ((text: string) => Promise<void>) | undefined,
    private readonly replyBoundMs: number,
  ) {}

  /** The probe engagement the timeout details name, once one happened. */
  get note(): string | undefined {
    return this.engagement;
  }

  /** A probe is on its way; the no-progress timer must not start a second one. */
  get sending(): boolean {
    return this.state === "sending";
  }

  /** A delivered probe has seen no frame at all yet. */
  get awaitingReply(): boolean {
    return this.state === "awaiting";
  }

  /** The reply so far ends in its number, which the next chunk may still continue. */
  get undecided(): boolean {
    return (
      this.reply !== undefined &&
      /\d$/.test(this.reply) &&
      this.exchange?.parseMinutes(this.reply) !== undefined
    );
  }

  /** Asks once per `key`. Never rejects: a refused steer makes the silence unprobeable. */
  async send(key: string): Promise<ProbeSend> {
    if (this.probedKey === key) return "already-probed";
    this.probedKey = key;
    if (!this.steer) {
      this.engagement = "unprobeable: the run has no session to steer";
      return "unprobeable";
    }
    if (!this.exchange) {
      this.engagement = "unprobeable: the turn carries no probe";
      return "unprobeable";
    }
    this.state = "sending";
    // The reply can overtake the steer command's own exit.
    this.reply = "";
    this.replyClosesAtMs = Number.POSITIVE_INFINITY;
    try {
      await this.steer(this.exchange.text);
    } catch (error) {
      this.state = "idle";
      this.reply = undefined;
      this.engagement = `unprobeable: ${errorMessage(error)}`;
      return "unprobeable";
    }
    if (this.state === "sending") {
      this.state = "awaiting";
      this.engagement = "probe delivered, no reply";
    }
    return "delivered";
  }

  /** Any frame proves the agent alive, so silence alone no longer ends the turn. */
  noteFrame(): void {
    if (this.state === "idle") return;
    this.state = "idle";
    this.replyClosesAtMs = Date.now() + this.replyBoundMs;
    this.engagement = "probe delivered, reply unparsed";
  }

  /**
   * Folds agent text into the reply and returns the declared wait in ms once a
   * complete `Silent N` arrived. Digits at the end may still continue in the
   * next chunk, so they count only when `ended`.
   */
  noteText(text: string, ended = false): number | undefined {
    if (this.reply === undefined) return undefined;
    // Only new chunks expire; the finalizing call may still close a late reply.
    if (!ended && Date.now() > this.replyClosesAtMs) {
      this.reply = undefined;
      return undefined;
    }
    this.reply = (this.reply + text).slice(-MAX_REPLY_CHARS);
    if (!ended && /\d$/.test(this.reply)) return undefined;
    const minutes = this.exchange?.parseMinutes(this.reply);
    if (minutes === undefined) return undefined;
    this.reply = undefined;
    this.state = "idle";
    // The wait it declared is over by the next silence, which may ask again.
    this.probedKey = undefined;
    this.engagement = `reply Silent ${minutes}min`;
    return silentWaitMs(minutes);
  }
}
