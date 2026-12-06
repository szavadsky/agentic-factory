/**
 * The mid-turn silence probe's public shapes (FI-103): the per-harness probe
 * capability and the reply exchange the shared policy in
 * `silence-probe.ts` decides over.
 */

/** A probe send's outcome: delivered to the session, or not probeable now. */
export type ProbeDelivery = "delivered" | "unprobeable";

/**
 * One harness's mid-turn probe capability. omp answers a steer while a tool
 * is in flight (backgrounding it); acpx never answers mid-turn. Unknown
 * capability counts as unprobeable.
 */
export interface HarnessProbe {
  /** Whether a probe sent now could be answered mid-turn. */
  canProbeNow(): boolean;
  /**
   * Sends the probe text; resolves `delivered` on acknowledgement, else
   * `unprobeable` (unsupported, unacked, or failed send). A rejection is
   * contained by the policy as unprobeable.
   */
  probe(text: string): Promise<ProbeDelivery>;
}

/** The probe text the kernel supplies and the lenient `Silent N` reply parse. */
export interface SilenceProbeExchange {
  readonly text: string;
  readonly parseMinutes: (text: string) => number | undefined;
}

/**
 * One probe policy decision: wait `wait` ms (the reply bound after a
 * delivered probe, the silence bound otherwise, always under the abort tier),
 * or abort with the cause `abort` names.
 */
export type SilenceProbeOutcome = { wait: number } | { abort: string };
