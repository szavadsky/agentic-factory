/** Fallback tier checks. */
import type { AliasConfig } from "../types.js";
import type { AliasContext, FallbackScan } from "./types.js";
import { scanLeg } from "./models.js";

/**
 * Scans one alias's fallback list. A literal tier is scanned on its own harness
 * (the alias's when unnamed) even when that harness cannot run, so an all-dead
 * ladder is visible; a named alias contributes its ladder to liveness.
 */
export async function checkFallbacks(
  ctx: AliasContext,
  key: string,
  alias: AliasConfig,
): Promise<FallbackScan> {
  const scan: FallbackScan = { legs: [], refs: [] };
  for (const [index, fallback] of (alias.fallbacks ?? []).entries()) {
    const tierKey = `${key}.fallbacks.${index}`;
    if ("alias" in fallback) {
      scan.refs.push({ alias: fallback.alias, key: `${tierKey}.alias` });
      continue;
    }
    scan.legs.push(
      await scanLeg(ctx, {
        key: tierKey,
        harness: fallback.harness ?? alias.harness,
        model: fallback.model,
        ...(fallback.effort !== undefined ? { effort: fallback.effort } : {}),
        label: "fallback",
      }),
    );
  }
  return scan;
}
