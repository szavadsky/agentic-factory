/** The public alias and scout checks. */

import { OMP_ID } from "../../harness/omp/types.js";
import type { AliasConfig, ConfigBundle } from "../types.js";
import { runsOnOmp } from "../preflight/checks.js";
import type { AliasContext, FallbackScan, PreflightWarning } from "./types.js";
import { add, checkEffort, checkedModel, scanPrimary } from "./models.js";
import { checkFallbacks } from "./tiers.js";

/** Scans one alias's primary and fallbacks, or nothing on an unregistered harness. */
async function scanAlias(
  ctx: AliasContext,
  name: string,
  alias: AliasConfig,
): Promise<FallbackScan> {
  const key = `aliases.${name}`;
  if (!ctx.harnesses.has(alias.harness)) return { legs: [], refs: [] };
  const [primary, fallbacks] = await Promise.all([
    scanPrimary(ctx, key, alias),
    checkFallbacks(ctx, key, alias),
  ]);
  return { legs: [primary, ...fallbacks.legs], refs: fallbacks.refs };
}

/**
 * Scans every configured alias: a `config` auth fault refuses the launch and a
 * `transient` one warns. Preflight detects config faults and never edits a
 * chain: a dead leg stays in its chain and turn-time fallback handles it.
 */
export async function resolveAliases(
  ctx: AliasContext,
  aliases: Record<string, AliasConfig>,
): Promise<PreflightWarning[]> {
  const warnings: PreflightWarning[] = [];
  const entries = await Promise.all(
    Object.entries(aliases).map(async ([name, alias]) => ({
      name,
      scan: await scanAlias(ctx, name, alias),
    })),
  );
  for (const { name, scan } of entries) {
    for (const leg of scan.legs) {
      if (leg.auth?.status !== "failed") continue;
      if (leg.auth.fault === "config") {
        add(ctx, `${leg.key}.auth`, leg.auth.message);
        continue;
      }
      warnings.push({
        alias: name,
        leg: leg.key,
        primary: leg.key === `aliases.${name}`,
        message: leg.auth.message,
      });
    }
  }
  return warnings;
}

export async function checkScouts(
  ctx: AliasContext,
  configs: ConfigBundle,
): Promise<void> {
  const scouts = configs.run.scouts;
  if (!scouts) return;
  if (!runsOnOmp(configs.run.aliases)) return;
  if (!ctx.harnesses.has(OMP_ID) || ctx.unavailable.has(OMP_ID)) return;
  const checked = await checkedModel(
    ctx,
    "scouts",
    OMP_ID,
    scouts.model,
    "model",
  );
  if (!checked) return;
  checkEffort(
    ctx,
    "scouts",
    OMP_ID,
    scouts.model,
    scouts.effort ?? checked.modelEffort,
    checked.effort,
  );
}
