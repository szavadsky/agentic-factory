/** Token counts of one acpx prompt result. */

import type { Usage } from "../types.js";
import { zeroUsage } from "../usage.js";
import type { AcpxUsageFields } from "./config.js";

function number(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : 0;
}

const DEFAULT_USAGE_FIELDS: Required<AcpxUsageFields> = {
  input: ["inputTokens"],
  cacheRead: ["cachedReadTokens"],
  cacheWrite: ["cachedWriteTokens", "cacheCreationInputTokens"],
  output: ["outputTokens"],
  thought: ["thoughtTokens"],
};

function first(source: Record<string, unknown>, names: string[]): number {
  for (const name of names) {
    const value = source[name];
    if (typeof value === "number") return number(value);
  }
  return 0;
}

/**
 * Token counts come from the prompt result; an absent usage stays unknown.
 * Reasoning stays disjoint from text output, as in the omp adapter. Field
 * names come from config; the defaults cover the probed agents.
 */
export function usageFromAcpxResult(
  raw: unknown,
  fields?: AcpxUsageFields,
): Usage {
  const usage = zeroUsage();
  if (!raw || typeof raw !== "object") return usage;
  const source = raw as Record<string, unknown>;
  const names = { ...DEFAULT_USAGE_FIELDS, ...fields };
  const output = first(source, names.output);
  const reasoning = first(source, names.thought);
  usage.in = first(source, names.input);
  usage.cacheRead = first(source, names.cacheRead);
  usage.cacheWrite5m = first(source, names.cacheWrite);
  // Some agents count thought inside output; others count it on top and
  // report totalTokens = input+output+reasoning+cache read/write. That total
  // is the only field that separates the two shapes; without it the inside
  // shape is assumed (config/acpx-verify.md §3). Reading it wrong moves
  // tokens between `out` and `reasoningOut` and drops them from the priced total.
  const total = first(source, ["totalTokens"]);
  const thoughtSeparate =
    reasoning > 0 &&
    total ===
      usage.in +
        usage.cacheRead +
        usage.cacheWrite5m +
        usage.cacheWrite1h +
        output +
        reasoning;
  usage.out = thoughtSeparate ? output : Math.max(0, output - reasoning);
  usage.reasoningOut = reasoning;
  return usage;
}
