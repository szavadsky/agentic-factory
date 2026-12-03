import type { Usage } from "../../src/harness/types.js";

/** An all-zero usage the caller patches per test. */
export function usage(patch: Partial<Usage> = {}): Usage {
  return {
    in: 0,
    cacheRead: 0,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    out: 0,
    reasoningOut: 0,
    ...patch,
  };
}

/** A usage carrying cost and token counts, the shape the cost tables sum. */
export function usageCosting(
  costUsd: number,
  input: number,
  output: number,
): Usage {
  return { ...usage({ in: input, out: output }), costUsd };
}
