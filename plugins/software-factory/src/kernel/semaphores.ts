/**
 * The run's named semaphores: the declarations merged from the three config
 * layers, plus one implicit max-1 semaphore per named subscription and one
 * implicit script semaphore when no config names or declares another. It
 * also provides the turn-name helpers naming the semaphores a turn holds,
 * and the shared store limits snapshot of merged maxima across a reload.
 */

import { sameBackpressureRule } from "../core/semaphore-backpressure.js";
import type { SemaphoreLimits } from "./gates-types.js";
import type { SemaphoreDeclaration } from "../core/semaphores-types.js";
import type { LeaseConfig } from "./config/types.js";
import type {
  ConfigLayer,
  MergedSemaphores,
  SemaphoreConflict,
  SemaphoreMaximaSnapshot,
} from "./semaphores-types.js";
import type { ConfigBundle } from "./types.js";

/** The layers in precedence order: an earlier declaration owns a name. */
function layers(
  configs: LeaseConfig,
): [ConfigLayer, readonly SemaphoreDeclaration[] | undefined][] {
  return [
    ["repo", configs.repo?.semaphores],
    ["process", configs.process?.semaphores],
    ["run", configs.run?.semaphores],
  ];
}

/** Every subscription string the run config names, on aliases and fallback tiers. */
function subscriptionNames(configs: LeaseConfig): string[] {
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

/** Every harness or subscription semaphore name a tier call can hold. */
export function tierSemaphoreCandidates(
  configs: ConfigBundle,
): ReadonlySet<string> {
  const names = new Set(subscriptionNames(configs));
  for (const harness of Object.values(configs.run?.harnesses ?? {})) {
    if (harness.semaphore !== undefined) names.add(harness.semaphore);
  }
  return names;
}

/**
 * One implicit max-1 semaphore per named subscription without an explicit declaration. An explicit declaration with the same name is the only override; there is no subscriptions table.
 */
export function implicitSubscriptionSemaphores(
  configs: LeaseConfig,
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

function cloneDeclaration(
  declaration: SemaphoreDeclaration,
): SemaphoreDeclaration {
  return {
    name: declaration.name,
    max: declaration.max,
    ...(declaration.tier !== undefined ? { tier: declaration.tier } : {}),
    ...(declaration.backpressure && declaration.backpressure.length > 0
      ? {
          backpressure: declaration.backpressure.map((rule) => ({
            ...rule,
          })),
        }
      : {}),
  };
}

function mergeTier(
  previous: SemaphoreDeclaration,
  declaration: SemaphoreDeclaration,
  layer: ConfigLayer,
  conflicts: SemaphoreConflict[],
): void {
  if (declaration.tier === undefined) return;
  if (previous.tier !== undefined && previous.tier !== declaration.tier) {
    conflicts.push({
      name: declaration.name,
      max: declaration.max,
      previousMax: previous.max,
      layer,
      field: "tier",
      message: `tier "${declaration.tier}" conflicts with another layer's tier "${previous.tier}" for "${declaration.name}"`,
    });
    return;
  }
  previous.tier = declaration.tier;
}

function mergeBackpressureRules(
  previous: SemaphoreDeclaration,
  declaration: SemaphoreDeclaration,
  layer: ConfigLayer,
  conflicts: SemaphoreConflict[],
): void {
  for (const rule of declaration.backpressure ?? []) {
    const existing = previous.backpressure?.find(
      (candidate) => candidate.target === rule.target,
    );
    if (existing === undefined) {
      previous.backpressure ??= [];
      previous.backpressure.push({ ...rule });
    } else if (!sameBackpressureRule(existing, rule)) {
      conflicts.push({
        name: declaration.name,
        max: declaration.max,
        previousMax: previous.max,
        layer,
        field: "backpressure",
        message: `backpressure rule targeting "${rule.target}" conflicts with another layer's rule for "${declaration.name}"`,
      });
    }
  }
}

function appendImplicitDeclarations(
  configs: LeaseConfig,
  declarations: SemaphoreDeclaration[],
): void {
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
}

/**
 * The declarations every layer contributes, plus one implicit max-1 semaphore per named subscription. Names are global, so the same
 * name declared in two layers is one semaphore; a differing max is a conflict
 * pre-flight refuses instead of letting one layer silently win. An explicit declaration with a subscription's name overrides its implicit semaphore.
 */
export function mergeSemaphoreDeclarations(
  configs: LeaseConfig,
): MergedSemaphores {
  const declarations: SemaphoreDeclaration[] = [];
  const byName = new Map<string, SemaphoreDeclaration>();
  const conflicts: SemaphoreConflict[] = [];
  for (const [layer, list] of layers(configs)) {
    for (const declaration of list ?? []) {
      const previous = byName.get(declaration.name);
      if (previous === undefined) {
        const cloned = cloneDeclaration(declaration);
        byName.set(declaration.name, cloned);
        declarations.push(cloned);
        continue;
      }
      if (previous.max !== declaration.max) {
        conflicts.push({
          name: declaration.name,
          max: declaration.max,
          previousMax: previous.max,
          layer,
        });
      }
      mergeTier(previous, declaration, layer, conflicts);
      mergeBackpressureRules(previous, declaration, layer, conflicts);
    }
  }
  appendImplicitDeclarations(configs, declarations);
  return { declarations, conflicts };
}

/** The implicit script semaphore's name and max when no config names or declares another. */
export const DEFAULT_SCRIPT_SEMAPHORE = "script";
export const DEFAULT_SCRIPT_SEMAPHORE_MAX = 8;

/** The semaphore name every script-only turn holds. */
export function scriptSemaphoreName(configs: LeaseConfig): string {
  return configs.run?.limits?.scriptSemaphore ?? DEFAULT_SCRIPT_SEMAPHORE;
}

/** The names a script-only turn acquires: its own script semaphore only. */
export function scriptSemaphoreNames(configs: ConfigBundle): string[] {
  return [scriptSemaphoreName(configs)];
}

/** The merged declarations for a bundle, or a thrown error naming the first conflicting declaration. */
export function declarationsOrThrow(
  configs: ConfigBundle,
): SemaphoreDeclaration[] {
  const { declarations, conflicts } = mergeSemaphoreDeclarations(configs);
  const conflict = conflicts[0];
  if (conflict !== undefined) {
    if (conflict.message !== undefined) {
      throw new Error(
        `semaphore "${conflict.name}" in the ${conflict.layer} layer: ${conflict.message}`,
      );
    }
    throw new Error(
      `semaphore "${conflict.name}" is declared with max ${conflict.max} in the ${conflict.layer} layer and max ${conflict.previousMax} elsewhere`,
    );
  }
  return declarations;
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

/** Validates the reloaded bundle's declarations and returns the semaphore maxima before and after the reload. */
export function semaphoreSnapshotAcrossReload(
  from: ConfigBundle,
  to: ConfigBundle,
): SemaphoreMaximaSnapshot {
  const before = maximaByName(mergeSemaphoreDeclarations(from).declarations);
  const after = maximaByName(declarationsOrThrow(to));
  return { before, after };
}

/** A config's semaphore maxima as the gate lease/cpu limit lookup. */
export function semaphoreLimits(
  declarations: readonly SemaphoreDeclaration[],
): SemaphoreLimits {
  const maxima = new Map(
    declarations.map((declaration) => [declaration.name, declaration.max]),
  );
  return { limit: (name) => maxima.get(name) };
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
