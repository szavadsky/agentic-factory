/**
 * The mid-turn silence probe: the text a silent turn is asked with and the
 * reply it declares a wait in. The adapter owns the timers and the exchange;
 * the kernel supplies text and parse through `TurnRequest.silenceProbe`.
 */

import type { SilenceProbeExchange } from "./silence-probe-types.js";
import { type TimeoutTier, timeoutTierDetails } from "./types.js";

/**
 * The silence probe text (HarnessTimeoutHandling): the agent declares a wait
 * with exactly `Silent N min`, parsed leniently. It names the task because a
 * late answer must not end the turn.
 */
const SILENCE_PROBE_TEXT =
  'You are silent for a while. If you are waiting on a running process, reply with exactly "Silent N min" (mechanical parsing), where N is the number of minutes you expect it to take, then go on with your task. If nothing is running any more, ignore this message and go on with your task.';

/** The lenient `Silent N` reply parse: the first digits after `silent`, for N >= 1. */
export function parseSilentMinutes(text: string): number | undefined {
  const match = /(?<![\w-])silent\s*(\d+)/i.exec(text);
  if (!match) return undefined;
  const minutes = Number(match[1]);
  return Number.isFinite(minutes) && minutes >= 1 ? minutes : undefined;
}

/** The largest setTimeout delay; a declared wait beyond it re-arms at the range. */
export const MAX_TIMER_DELAY_MS = 2_147_483_647;

/**
 * A declared `Silent N` wait in ms, clamped to the timer range so an absurd N
 * waits long instead of overflowing into an instant fire.
 */
export function silentWaitMs(minutes: number): number {
  return Math.min(minutes * 60_000, MAX_TIMER_DELAY_MS);
}

/**
 * The kernel's probe exchange: the shared text and parse every kernel turn
 * carries, so a future per-agent variation needs no adapter change. Adapters
 * read it off the request and fall back to it when absent.
 */
export const DEFAULT_SILENCE_PROBE: SilenceProbeExchange = {
  text: SILENCE_PROBE_TEXT,
  parseMinutes: parseSilentMinutes,
};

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
