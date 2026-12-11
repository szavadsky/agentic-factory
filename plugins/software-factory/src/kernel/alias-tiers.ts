/**
 * Alias-ladder resolution at the config layer: the legs an alias's primary
 * and fallbacks name, before any live harness is bound. The kernel binds each
 * leg to its harness; the canary reads the same legs to probe the run
 * config's efforts, so the run's ladder is walked once.
 */

import type { AliasConfig, AliasTier, FallbackModelConfig } from "./types.js";

/**
 * Whether a literal fallback runs on a harness or model other than the given
 * primary. An unnamed harness is the primary's, so only the model can differ.
 */
export function fallbackChangesPrimary(
  fallback: Pick<FallbackModelConfig, "harness" | "model">,
  primary: { harness: string; model: string },
): boolean {
  return (
    fallback.model !== primary.model ||
    (fallback.harness !== undefined && fallback.harness !== primary.harness)
  );
}

/**
 * The pool a literal fallback draws on: its own subscription, the alias's when
 * it keeps the primary's harness and model or declares `sharesPool`, and none
 * (so the key is harness+model) when it changes either without declaring.
 */
export function fallbackTierSubscription(
  fallback: FallbackModelConfig,
  aliasSubscription: string | undefined,
  changesPrimary: boolean,
): string | undefined {
  if (fallback.subscription !== undefined) return fallback.subscription;
  if (changesPrimary && fallback.sharesPool !== true) return undefined;
  return aliasSubscription;
}

/** Adds one leg unless an earlier leg already names the same harness, model and effort. */
function pushAliasTier(
  out: AliasTier[],
  seen: Set<string>,
  tier: AliasTier,
): void {
  const key = `${tier.harness}\u0000${tier.model}\u0000${tier.effort ?? ""}`;
  if (seen.has(key)) return;
  seen.add(key);
  out.push(tier);
}

/**
 * The one rendering of a fallback-alias cycle shared by the preflight finding
 * and the ladder-resolution error: `undefined` when `target` is not on `path`,
 * else the cycle from `target`'s first occurrence back to `target`.
 */
export function fallbackAliasCycle(
  path: readonly string[],
  target: string,
): string | undefined {
  const at = path.indexOf(target);
  if (at === -1) return undefined;
  return `fallback alias chain forms a cycle: ${[...path.slice(at), target].join(" -> ")}`;
}

/**
 * The one walk shared by the preflight finding and the PM ladder's error:
 * follows `escalateTo` from `name`, returning the chain as a cycle message
 * when an alias repeats, and `undefined` when the chain ends.
 */
export function escalateToCycle(
  aliases: Record<string, AliasConfig>,
  name: string,
): string | undefined {
  const seen: string[] = [name];
  const visited = new Set(seen);
  let current = aliases[name]?.escalateTo;
  while (current !== undefined) {
    if (visited.has(current)) {
      return `escalateTo chain forms a cycle: ${[...seen, current].join(" -> ")}`;
    }
    seen.push(current);
    visited.add(current);
    current = aliases[current]?.escalateTo;
  }
  return undefined;
}

/**
 * Appends one alias's ladder to `out`: its primary, then each fallback in
 * order. A fallback that names another alias contributes that alias's whole
 * ladder, so each of its legs keeps the named alias's own defaults and quota
 * pools. An alias already on `path` is a cycle, refused at pre-flight and
 * never walked twice here.
 */
function collectAliasTiers(
  aliases: Record<string, AliasConfig>,
  aliasName: string,
  path: readonly string[],
  out: AliasTier[],
  seen: Set<string>,
): void {
  const alias = aliases[aliasName];
  if (!alias) throw new Error(`run config has no alias "${aliasName}"`);
  pushAliasTier(out, seen, {
    alias: aliasName,
    harness: alias.harness,
    model: alias.model,
    ...(alias.effort ? { effort: alias.effort } : {}),
    ...(alias.subscription ? { subscription: alias.subscription } : {}),
  });
  for (const fallback of alias.fallbacks ?? []) {
    if ("alias" in fallback) {
      const target = fallback.alias;
      if (!aliases[target])
        throw new Error(
          `fallback alias "${target}" names no run-config alias (needed by alias "${aliasName}")`,
        );
      const cycle = fallbackAliasCycle(path, target);
      if (cycle !== undefined) throw new Error(cycle);
      collectAliasTiers(aliases, target, [...path, target], out, seen);
      continue;
    }
    const changesPrimary = fallbackChangesPrimary(fallback, {
      harness: alias.harness,
      model: alias.model,
    });
    const subscription = fallbackTierSubscription(
      fallback,
      alias.subscription,
      changesPrimary,
    );
    pushAliasTier(out, seen, {
      alias: aliasName,
      harness: fallback.harness ?? alias.harness,
      model: fallback.model,
      ...(fallback.effort ? { effort: fallback.effort } : {}),
      ...(subscription ? { subscription } : {}),
    });
  }
}

/**
 * The alias's full ladder, primary first, deduplicated by harness, model and
 * effort. A fallback names a model on another harness, or another alias whose
 * ladder is reused as-is.
 */
export function aliasTiers(
  aliases: Record<string, AliasConfig>,
  aliasName: string,
): AliasTier[] {
  const out: AliasTier[] = [];
  collectAliasTiers(aliases, aliasName, [aliasName], out, new Set());
  return out;
}
