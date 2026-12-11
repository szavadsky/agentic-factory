/**
 * The shared mid-turn silence probe policy (FI-103), invoked from each
 * adapter's own no-progress timer (the `closeHarnessChild` pattern): the
 * kernel cannot see the adapter timers, so it supplies only the probe text
 * and the reply parse through `TurnRequest.silenceProbe`.
 */

import type {
  HarnessProbe,
  ProbeDelivery,
  SilenceProbeExchange,
  SilenceProbeOutcome,
} from "./silence-probe-types.js";
import {
  type TimeoutTier,
  type TurnRequest,
  timeoutTierDetails,
} from "./types.js";

/**
 * The silence probe text (HarnessTimeoutHandling): the agent answers a
 * declared wait with exactly `Silent N min`, parsed leniently.
 */
export const SILENCE_PROBE_TEXT =
  'You are silent for a while. Please reply with exactly "Silent N min" (mechanical parsing), where N is a number indicating that you are waiting on a process you expect to take N minutes.';

/** The lenient `Silent N` reply parse: the first digits after `silent`, for N >= 1. */
export function parseSilentMinutes(text: string): number | undefined {
  const match = /silent\s*(\d+)/i.exec(text);
  if (!match) return undefined;
  const minutes = Number(match[1]);
  return Number.isFinite(minutes) && minutes >= 1 ? minutes : undefined;
}

/** The largest setTimeout delay; a declared wait beyond it re-arms at the range. */
const MAX_TIMER_DELAY_MS = 2_147_483_647;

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
 * The no-progress decision: probe only when the harness can answer now; any
 * silence the harness cannot answer counts as a declared wait the adapter
 * re-arms, ending only at its own repeated-silence bound (acpx) or the abort
 * tier; an unanswerable probe never decides the turn itself. A
 * delivered probe waits the response tier for the reply (the silence bound
 * when the response tier is disabled); the adapter parses the following turn
 * text and settles the reply.
 */
export async function onNoProgress(
  probe: HarnessProbe,
  tiers: TurnRequest["timeouts"],
  opts?: { text?: string },
): Promise<SilenceProbeOutcome> {
  if (!probe.canProbeNow()) return { wait: tiers.noProgressMs };
  let delivery: ProbeDelivery;
  try {
    delivery = await probe.probe(opts?.text ?? SILENCE_PROBE_TEXT);
  } catch {
    // A failed send proves nothing about the tool's health: wait under abort.
    return { wait: tiers.noProgressMs };
  }
  if (delivery !== "delivered") return { wait: tiers.noProgressMs };
  return {
    wait: tiers.responseMs > 0 ? tiers.responseMs : tiers.noProgressMs,
  };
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
