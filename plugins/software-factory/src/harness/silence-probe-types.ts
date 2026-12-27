/** The mid-turn silence probe's public shape. */

/** The probe text the kernel supplies and the lenient `Silent N` reply parse. */
export interface SilenceProbeExchange {
  readonly text: string;
  readonly parseMinutes: (text: string) => number | undefined;
}
