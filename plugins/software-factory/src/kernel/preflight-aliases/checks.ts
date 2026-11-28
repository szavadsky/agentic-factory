/** The public alias and scout checks. */

import { OMP_ID } from "../../harness/omp/types.js";
import type { AliasConfig, ConfigBundle } from "../types.js";
import { runsOnOmp } from "../preflight/checks.js";
import type { AliasContext, AliasLeg, FallbackScan } from "./types.js";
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
  const legs = [await scanPrimary(ctx, key, alias)];
  const fallbacks = await checkFallbacks(ctx, key, alias);
  legs.push(...fallbacks.legs);
  return { legs, refs: fallbacks.refs };
}

/** Whether a leg can carry a role: its model checked and its auth is not failed. */
function legLive(leg: AliasLeg): boolean {
  return leg.auth !== undefined && leg.auth.status !== "failed";
}

/**
 * Whether any leg in this alias's ladder can carry a role, following fallback
 * aliases. A cycle (refused elsewhere) contributes no live leg.
 */
function aliasLive(
  scans: ReadonlyMap<string, FallbackScan>,
  name: string,
  seen: Set<string>,
): boolean {
  if (seen.has(name)) return false;
  seen.add(name);
  const scan = scans.get(name);
  if (!scan) return false;
  if (scan.legs.some(legLive)) return true;
  return scan.refs.some((ref) => aliasLive(scans, ref, seen));
}

/** Records a failed leg as one chain resolution drops. */
function markDead(dead: Map<string, Set<string>>, leg: AliasLeg): void {
  if (leg.auth?.status !== "failed") return;
  const models = dead.get(leg.harness) ?? new Set<string>();
  models.add(leg.model);
  dead.set(leg.harness, models);
}

/**
 * Scans every configured alias and returns the legs whose auth failed. A
 * failed leg is dropped from every chain — the launch serves on the remaining
 * legs — and its `<key>.auth` finding is raised only when the alias has no live
 * leg left, so one dead fallback never refuses a launch that still has one.
 */
export async function resolveAliases(
  ctx: AliasContext,
  aliases: Record<string, AliasConfig>,
): Promise<Map<string, Set<string>>> {
  const scans = new Map<string, FallbackScan>();
  for (const [name, alias] of Object.entries(aliases)) {
    scans.set(name, await scanAlias(ctx, name, alias));
  }
  const dead = new Map<string, Set<string>>();
  for (const scan of scans.values()) {
    for (const leg of scan.legs) markDead(dead, leg);
  }
  for (const [name, scan] of scans) {
    if (aliasLive(scans, name, new Set())) continue;
    for (const leg of scan.legs) {
      if (leg.auth?.status === "failed") {
        add(ctx, `${leg.key}.auth`, leg.auth.message);
      }
    }
  }
  return dead;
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
