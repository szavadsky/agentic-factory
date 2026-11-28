/** Fallback tier checks. */

import type { AliasConfig, FallbackModelConfig } from "../types.js";
import type { AliasContext, AliasLeg, FallbackScan } from "./types.js";
import { checkAuth, checkEffort, checkedModel } from "./models.js";

/** Checks one fallback model's own effort; it never inherits the alias's. */
async function checkTierModel(
  ctx: AliasContext,
  tierKey: string,
  fallback: FallbackModelConfig,
  tierHarness: string,
): Promise<boolean> {
  if (ctx.unavailable.has(tierHarness)) return false;
  const tier = await checkedModel(
    ctx,
    tierKey,
    tierHarness,
    fallback.model,
    "fallback",
  );
  if (!tier) return false;
  checkEffort(
    ctx,
    tierKey,
    tierHarness,
    fallback.model,
    fallback.effort ?? tier.modelEffort,
    tier.effort,
  );
  return true;
}

/**
 * Scans one fallback tier: its harness, model, effort and auth. A tier on an
 * unavailable harness or a refused model gets no auth probe and cannot be a
 * live leg.
 */
async function scanTier(
  ctx: AliasContext,
  tierKey: string,
  fallback: FallbackModelConfig,
  tierHarness: string,
): Promise<AliasLeg> {
  const leg: AliasLeg = {
    key: tierKey,
    harness: tierHarness,
    model: fallback.model,
  };
  if (!(await checkTierModel(ctx, tierKey, fallback, tierHarness))) return leg;
  leg.auth = await checkAuth(ctx, tierHarness, fallback.model);
  return leg;
}

/**
 * Scans one alias's fallback list. A tier on an unregistered harness can run
 * nothing, so its models are not probed; a named alias is scanned under its own
 * key, and its name is returned so this alias's liveness follows that ladder.
 */
export async function checkFallbacks(
  ctx: AliasContext,
  key: string,
  alias: AliasConfig,
): Promise<FallbackScan> {
  const scan: FallbackScan = { legs: [], refs: [] };
  for (const [index, fallback] of (alias.fallbacks ?? []).entries()) {
    if ("alias" in fallback) {
      scan.refs.push(fallback.alias);
      continue;
    }
    if (
      fallback.harness !== undefined &&
      !ctx.harnesses.has(fallback.harness)
    ) {
      continue;
    }
    const tierHarness = fallback.harness ?? alias.harness;
    scan.legs.push(
      await scanTier(ctx, `${key}.fallbacks.${index}`, fallback, tierHarness),
    );
  }
  return scan;
}
