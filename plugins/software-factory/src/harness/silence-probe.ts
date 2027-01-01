/**
 * The mid-turn silence probe's reply parsing and timeout wording. The kernel
 * renders the text and passes it with the parse through
 * `TurnRequest.silenceProbe`; the adapter owns the timers and the exchange.
 */

import { MAX_TIMER_DELAY_MS } from "../core/clock.js";
import { type TimeoutTier, timeoutTierDetails } from "./types.js";

/** The lenient `Silent N` reply parse: the first digits after `silent`, for N >= 1. The agent declares a wait with exactly `Silent N min`, parsed leniently (HarnessTimeoutHandling). */
export function parseSilentMinutes(text: string): number | undefined {
  const match = /(?<![\w-])silent\s*(\d+)/i.exec(text);
  if (!match) return undefined;
  const minutes = Number(match[1]);
  return Number.isFinite(minutes) && minutes >= 1 ? minutes : undefined;
}

/**
 * A declared `Silent N` wait in ms, clamped to the timer range so an absurd N
 * waits long instead of overflowing into an instant fire.
 */
export function silentWaitMs(minutes: number): number {
  return Math.min(minutes * 60_000, MAX_TIMER_DELAY_MS);
}

/**
 * The timeout details for a probe-engaged end: the fired tier and bound plus
 * the probe result. Ends without a probe keep the bare tier details.
 */
export function probeTimeoutDetails(
  tier: TimeoutTier,
  ms: number,
  probeNote: string | undefined,
): string {
  const base = timeoutTierDetails(tier, ms);
  return probeNote ? `${base} (probe: ${probeNote})` : base;
}
