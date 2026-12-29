/**
 * Runtime semaphore slots for task turns: script-only work holds the script
 * semaphore, while the agentic step, harness, subscription and overall counts
 * are held only while an agent turn actually runs.
 */
import type { Release, SlotHold } from "../core/semaphores-types.js";
import { admittedTarget, tierIdentity } from "./flow-context-targets.js";
import type {
  AgentGate,
  AgentSlotLease,
  ResolvedTier,
  TurnTarget,
} from "./flow-types.js";
import type { KernelRuntime } from "./types.js";
import {
  semaphoresFor,
  scriptSemaphoreNames,
  tierSemaphoreCandidates,
  tierSemaphoreNames,
  turnBoundSemaphoreNames,
} from "./semaphores.js";

/** One distinct sorted name list. */
function distinctSorted(names: readonly string[]): readonly string[] {
  return [...new Set(names)].sort();
}

/** The tier-specific names a lease owns beyond its snapshotted turn bounds. */
function tierSlotNames(
  runtime: KernelRuntime,
  tier: ResolvedTier,
  bounds: ReadonlySet<string>,
): readonly string[] {
  return distinctSorted(
    tierSemaphoreNames(runtime.configs, tier).filter(
      (name) => !bounds.has(name),
    ),
  );
}

/** All semaphore names a tier call holds: its turn bounds plus its slot names. */
function fullSlotNames(
  bounds: readonly string[],
  slotNames: readonly string[],
): readonly string[] {
  return distinctSorted([...bounds, ...slotNames]);
}

/**
 * Takes one script slot without waiting, or undefined when the script limit
 * is full. Gate-waiting checks (turns) pass `reserveForProgress` so they
 * never take the last quarter of script permits, leaving merge/publication
 * and step work able to progress; pools under 4 get no reserve.
 */
export function tryAcquireScriptSlot(
  runtime: KernelRuntime,
  reserveForProgress = false,
): Release | undefined {
  const semaphores = semaphoresFor(runtime.configs);
  const names = scriptSemaphoreNames(runtime.configs);
  if (reserveForProgress) {
    const m = semaphores.limit(names[0]!);
    if (
      m !== undefined &&
      Math.floor(m / 4) > 0 &&
      semaphores.held(names[0]!) >= m - Math.floor(m / 4)
    ) {
      return undefined;
    }
  }
  return semaphores.tryAcquire(names);
}

/** Takes one script slot, queuing behind the script limit when it is full. */
export function acquireScriptSlot(
  runtime: KernelRuntime,
  signal?: AbortSignal,
): Promise<Release> {
  return semaphoresFor(runtime.configs).acquire(
    scriptSemaphoreNames(runtime.configs),
    signal,
  );
}

interface FittedTier {
  tier: ResolvedTier;
  hold: SlotHold;
  bounds: readonly string[];
  names: readonly string[];
}

/** The first tier whose full turn name set is free, with its hold taken; a session-holding target offers only its holder. */
function fittingTier(
  runtime: KernelRuntime,
  target: TurnTarget,
  stepSemaphores: readonly string[] | undefined,
): FittedTier | undefined {
  const semaphores = semaphoresFor(runtime.configs);
  const bounds = distinctSorted(
    turnBoundSemaphoreNames(runtime.configs, stepSemaphores),
  );
  const boundSet = new Set(bounds);
  const offered = target.sessionHeld ? target.tiers.slice(0, 1) : target.tiers;
  for (const tier of offered) {
    const names = fullSlotNames(bounds, tierSlotNames(runtime, tier, boundSet));
    const hold = semaphores.tryAcquireHold(names);
    if (hold !== undefined) return { tier, hold, bounds, names };
  }
  return undefined;
}

/**
 * Builds a lease over an acquired full name set: the snapshotted turn bounds
 * and the current tier's slot stay held while `useTier` swaps to the tier
 * actually called. A contended switch releases every held count before
 * waiting for the full new set, so overlapping step/tier names cannot form a
 * circular wait; the granted hold covers the full set during the call.
 */
function agentSlotLease(
  runtime: KernelRuntime,
  target: TurnTarget,
  fitted: FittedTier,
  notify?: () => void,
): AgentSlotLease {
  const semaphores = semaphoresFor(runtime.configs);
  const bounds = fitted.bounds;
  const boundSet = new Set(bounds);
  let holds: SlotHold[] = [fitted.hold];
  let held = new Set(fitted.names);
  let released = false;

  const releaseNames = (names: readonly string[], wake: boolean): void => {
    let changed = false;
    for (const name of names) {
      if (!held.delete(name)) continue;
      changed = true;
    }
    if (!changed) return;
    for (const hold of holds) hold.releaseNames(names);
    if (held.size === 0) holds = [];
    if (wake) notify?.();
  };

  const releaseAll = (wake: boolean): void => {
    if (holds.length === 0 && held.size === 0) return;
    for (const hold of holds) hold.release();
    holds = [];
    held = new Set();
    if (wake) notify?.();
  };

  const nextFullNames = (tier: ResolvedTier): readonly string[] =>
    fullSlotNames(bounds, tierSlotNames(runtime, tier, boundSet));

  const prepare = (
    tier: ResolvedTier,
  ): { next: readonly string[]; missing: readonly string[] } => {
    const next = nextFullNames(tier);
    const nextSet = new Set(next);
    const extra = [...held].filter((name) => !nextSet.has(name));
    if (extra.length > 0) releaseNames(extra, true);
    const missing = next.filter((name) => !held.has(name));
    return { next, missing };
  };

  const tryUseTier = (tier: ResolvedTier): boolean => {
    if (released) return false;
    const { missing } = prepare(tier);
    if (missing.length === 0) return true;
    const hold = semaphores.tryAcquireHold(missing);
    if (hold === undefined) return false;
    holds.push(hold);
    for (const name of missing) held.add(name);
    return true;
  };

  const useTier = async (
    tier: ResolvedTier,
    signal?: AbortSignal,
  ): Promise<void> => {
    if (released) return;
    const { next, missing } = prepare(tier);
    if (missing.length === 0) return;
    const immediate = semaphores.tryAcquireHold(missing);
    if (immediate !== undefined) {
      holds.push(immediate);
      for (const name of missing) held.add(name);
      return;
    }
    const candidates = tierSemaphoreCandidates(runtime.configs);
    if ([...held].every((name) => !candidates.has(name))) {
      const hold = await semaphores.acquireHold(missing, signal);
      if (released) {
        hold.release();
        return;
      }
      holds.push(hold);
      for (const name of missing) held.add(name);
      return;
    }
    releaseAll(true);
    const hold = await semaphores.acquireHold(next, signal);
    if (released) {
      hold.release();
      return;
    }
    holds = [hold];
    held = new Set(next);
  };

  const release = (): void => {
    if (released) return;
    released = true;
    releaseAll(false);
  };

  return {
    target: admittedTarget(runtime, target, tierIdentity(fitted.tier)),
    release,
    tryUseTier,
    useTier,
  };
}

/**
 * The first tier whose admission counts are below their caps without waiting,
 * or undefined when every tier in the chain is at its cap. Any hold taken
 * while probing is released.
 */
export function availableAgentTier(
  runtime: KernelRuntime,
  target: TurnTarget,
  stepSemaphores: readonly string[] | undefined,
): ResolvedTier | undefined {
  const fitted = fittingTier(runtime, target, stepSemaphores);
  if (fitted === undefined) return undefined;
  fitted.hold.release();
  return fitted.tier;
}

/**
 * Tries to take the admission counts (step, harness, subscription and
 * overall) for the first tier that fits, returning the tier's lease without
 * waiting, or undefined when every tier is at its cap. The target narrows to
 * the chosen tier's tail of the chain so its fallback behavior and identity
 * stay fixed.
 */
export function tryAcquireAgentSlot(
  runtime: KernelRuntime,
  target: TurnTarget,
  stepSemaphores: readonly string[] | undefined,
  notify?: () => void,
): AgentSlotLease | undefined {
  if (target.tiers.length === 0) return undefined;
  const fitted = fittingTier(runtime, target, stepSemaphores);
  if (fitted === undefined) return undefined;
  return agentSlotLease(runtime, target, fitted, notify);
}

/**
 * Takes the admission counts (step, harness, subscription and overall) for
 * the first tier that fits, or queues on the first tier's set when every tier
 * is at its cap. The target narrows to the chosen tier's tail of the chain so
 * its fallback behavior and identity stay fixed.
 */
export async function acquireAgentSlot(
  runtime: KernelRuntime,
  target: TurnTarget,
  stepSemaphores: readonly string[] | undefined,
  notify?: () => void,
): Promise<AgentSlotLease | undefined> {
  if (target.tiers.length === 0) return undefined;
  const immediate = tryAcquireAgentSlot(
    runtime,
    target,
    stepSemaphores,
    notify,
  );
  if (immediate !== undefined) return immediate;
  const semaphores = semaphoresFor(runtime.configs);
  const first = target.tiers[0]!;
  const bounds = distinctSorted(
    turnBoundSemaphoreNames(runtime.configs, stepSemaphores),
  );
  const names = fullSlotNames(
    bounds,
    tierSlotNames(runtime, first, new Set(bounds)),
  );
  const hold = await semaphores.acquireHold(names);
  return agentSlotLease(
    runtime,
    target,
    { tier: first, hold, bounds, names },
    notify,
  );
}

/** Releases a slot hold, waking dispatch only when one was actually held. */
export function releaseSlot(
  release: Release | undefined,
  notify?: () => void,
): undefined {
  if (release === undefined) return undefined;
  release();
  notify?.();
  return undefined;
}

/** Reserves the pending agent gate for one admitted step action. */
export function reserveAgentGate(
  gate: AgentGate | undefined,
): number | undefined {
  if (gate === undefined) return undefined;
  const ticket = gate.nextTicket++;
  gate.pending = ticket;
  return ticket;
}

/** Clears the pending marker when the ticket's step took or abandoned its agent slot. */
export function releaseAgentGate(
  gate: AgentGate | undefined,
  ticket: number | undefined,
): void {
  if (gate === undefined || ticket === undefined) return;
  if (gate.pending === ticket) gate.pending = undefined;
}

/** Closes the agent gate until the settling action completes. */
export function invalidateAgentGate(gate: AgentGate | undefined): void {
  if (gate !== undefined) gate.open = false;
}
