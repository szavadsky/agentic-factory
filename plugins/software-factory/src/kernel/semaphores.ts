/**
 * The run's named semaphores: the declarations merged from the three config
 * layers plus one implicit max-1 semaphore per named subscription, the names
 * one turn holds, and one registry per config bundle so a gate and a live
 * turn naming the same semaphore share its counts.
 */

import { Semaphores } from "../core/semaphores.js";
import type { SemaphoreDeclaration } from "../core/semaphores-types.js";
import type {
  ConfigLayer,
  MergedSemaphores,
  SemaphoreConflict,
  SemaphoreMaximaSnapshot,
} from "./semaphores-types.js";
import type { ConfigBundle } from "./types.js";

/** The layers in precedence order: an earlier declaration owns a name. */
function layers(
  configs: ConfigBundle,
): [ConfigLayer, readonly SemaphoreDeclaration[] | undefined][] {
  return [
    ["repo", configs.repo?.semaphores],
    ["process", configs.process?.semaphores],
    ["run", configs.run?.semaphores],
  ];
}

/** Every subscription string the run config names, on aliases and fallback tiers. */
function subscriptionNames(configs: ConfigBundle): string[] {
  const names = new Set<string>();
  for (const alias of Object.values(configs.run?.aliases ?? {})) {
    if (alias.subscription !== undefined) names.add(alias.subscription);
    for (const fallback of alias.fallbacks ?? []) {
      if ("model" in fallback && fallback.subscription !== undefined)
        names.add(fallback.subscription);
    }
  }
  return [...names];
}

/**
 * One implicit max-1 semaphore per named subscription without an explicit declaration. An explicit declaration with the same name is the only override; there is no subscriptions table.
 */
export function implicitSubscriptionSemaphores(
  configs: ConfigBundle,
): SemaphoreDeclaration[] {
  const explicit = new Set(
    layers(configs).flatMap(([, list]) =>
      (list ?? []).map((declaration) => declaration.name),
    ),
  );
  return subscriptionNames(configs)
    .filter((name) => !explicit.has(name))
    .sort()
    .map((name) => ({ name, max: 1 }));
}

/**
 * The declarations every layer contributes, plus one implicit max-1 semaphore per named subscription. Names are global, so the same
 * name declared in two layers is one semaphore; a differing max is a conflict
 * pre-flight refuses instead of letting one layer silently win. An explicit declaration with a subscription's name overrides its implicit semaphore.
 */
export function mergeSemaphoreDeclarations(
  configs: ConfigBundle,
): MergedSemaphores {
  const declarations: SemaphoreDeclaration[] = [];
  const byName = new Map<string, number>();
  const conflicts: SemaphoreConflict[] = [];
  for (const [layer, list] of layers(configs)) {
    for (const declaration of list ?? []) {
      const previousMax = byName.get(declaration.name);
      if (previousMax === undefined) {
        byName.set(declaration.name, declaration.max);
        declarations.push(declaration);
      } else if (previousMax !== declaration.max) {
        conflicts.push({
          name: declaration.name,
          max: declaration.max,
          previousMax,
          layer,
        });
      }
    }
  }
  declarations.push(...implicitSubscriptionSemaphores(configs));
  const scriptName = scriptSemaphoreName(configs);
  if (
    configs.run?.limits?.scriptSemaphore === undefined &&
    !declarations.some((declaration) => declaration.name === scriptName)
  ) {
    declarations.push({
      name: scriptName,
      max: DEFAULT_SCRIPT_SEMAPHORE_MAX,
    });
  }
  return { declarations, conflicts };
}

/** The implicit script semaphore's name and max when no config names or declares another. */
export const DEFAULT_SCRIPT_SEMAPHORE = "script";
export const DEFAULT_SCRIPT_SEMAPHORE_MAX = 8;

/** The semaphore name every script-only turn holds. */
export function scriptSemaphoreName(configs: ConfigBundle): string {
  return configs.run?.limits?.scriptSemaphore ?? DEFAULT_SCRIPT_SEMAPHORE;
}

/** The names a script-only turn acquires: its own script semaphore only. */
export function scriptSemaphoreNames(configs: ConfigBundle): string[] {
  return [scriptSemaphoreName(configs)];
}

const registries = new WeakMap<ConfigBundle, Semaphores>();

/**
 * The config bundle's one registry. Gates and every turn of a launch resolve
 * it from the same bundle, which is what makes a gate and a live turn on one
 * name wait for each other; a conflicting declaration is a config defect
 * pre-flight already refused, so reaching one here fails loudly.
 */
/**
 * The merged declarations for a bundle, or a thrown error naming the first
 * conflicting declaration: such a conflict is a config defect pre-flight
 * already refused, so reaching one here fails loudly.
 */
export function declarationsOrThrow(
  configs: ConfigBundle,
): SemaphoreDeclaration[] {
  const { declarations, conflicts } = mergeSemaphoreDeclarations(configs);
  const conflict = conflicts[0];
  if (conflict !== undefined) {
    throw new Error(
      `semaphore "${conflict.name}" is declared with max ${conflict.max} in the ${conflict.layer} layer and max ${conflict.previousMax} elsewhere`,
    );
  }
  return declarations;
}

export function semaphoresFor(configs: ConfigBundle): Semaphores {
  const existing = registries.get(configs);
  if (existing !== undefined) return existing;
  const declarations = declarationsOrThrow(configs);
  const registry = new Semaphores(declarations);
  registries.set(configs, registry);
  return registry;
}

function maximaByName(
  declarations: readonly SemaphoreDeclaration[],
): Record<string, number> {
  const maxima: Record<string, number> = {};
  for (const declaration of declarations) {
    maxima[declaration.name] = declaration.max;
  }
  return maxima;
}

/**
 * Carry semaphore state across a config reload from one bundle to another.
 *
 * A reload must never mint a second pool while holders live in the first:
 * if a pool already exists for `from`, it is retuned to `to`'s declarations
 * in place and seeded under `to`, so live holders keep counting in the one
 * pool. When no pool exists yet nothing is carried (the fresh pool mints
 * with the new maxima on first use). Conflicting declarations in `to` throw
 * (via `declarationsOrThrow`) before any pool or registry entry changes.
 */
export function carrySemaphoresAcrossReload(
  from: ConfigBundle,
  to: ConfigBundle,
): SemaphoreMaximaSnapshot {
  const before = maximaByName(mergeSemaphoreDeclarations(from).declarations);
  const toDeclarations = declarationsOrThrow(to);
  const after = maximaByName(toDeclarations);
  const existing = registries.get(from);
  if (existing !== undefined) {
    existing.retune(toDeclarations);
    registries.set(to, existing);
  }
  return { before, after };
}

/**
 * The names a dispatch-admitted task turn holds: the run's overall semaphore
 * cap plus the step, harness and subscription names for the turn.
 */
export function admittedTurnSemaphoreNames(
  configs: ConfigBundle,
  step: readonly string[] | undefined,
  tier: { harness: { id: string }; subscription?: string },
): string[] {
  return [
    ...turnBoundSemaphoreNames(configs, step),
    ...tierSemaphoreNames(configs, tier),
  ];
}

/** The turn-wide bounds a dispatch-admitted task turn holds: overall plus its step semaphores. */
export function turnBoundSemaphoreNames(
  configs: ConfigBundle,
  step: readonly string[] | undefined,
): string[] {
  const names = [...(step ?? [])];
  const overall = configs.run?.limits?.overallSemaphore;
  if (overall !== undefined) names.unshift(overall);
  return names;
}

/** The harness and subscription semaphore names one tier call holds. */
export function tierSemaphoreNames(
  configs: ConfigBundle,
  tier: { harness: { id: string }; subscription?: string },
): string[] {
  const names: string[] = [];
  const harness = configs.run?.harnesses?.[tier.harness.id]?.semaphore;
  if (harness !== undefined) names.push(harness);
  if (
    tier.subscription !== undefined &&
    isDeclared(configs, tier.subscription)
  ) {
    names.push(tier.subscription);
  }
  return names;
}

/**
 * The names any other agent turn on `tier` holds (a boundary or a bare
 * harness call), one per distinct name: the step's, the harness's and the
 * subscription's. Every named subscription has an implicit max-1 semaphore
 * unless declared, so the subscription always bounds the turn.
 */
export function turnSemaphoreNames(
  configs: ConfigBundle,
  step: readonly string[] | undefined,
  tier: { harness: { id: string }; subscription?: string },
): string[] {
  return [...(step ?? []), ...tierSemaphoreNames(configs, tier)];
}

function isDeclared(configs: ConfigBundle, name: string): boolean {
  return mergeSemaphoreDeclarations(configs).declarations.some(
    (declaration) => declaration.name === name,
  );
}
