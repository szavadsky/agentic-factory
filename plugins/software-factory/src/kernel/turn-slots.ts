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
  admittedTurnSemaphoreNames,
  semaphoresFor,
  scriptSemaphoreNames,
  tierSemaphoreNames,
  turnBoundSemaphoreNames,
} from "./semaphores.js";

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
export function acquireScriptSlot(runtime: KernelRuntime): Promise<Release> {
  return semaphoresFor(runtime.configs).acquire(
    scriptSemaphoreNames(runtime.configs),
  );
}

function sameNames(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((name, index) => name === b[index]);
}

/** The tier-specific names a lease owns beyond the turn's step/overall bounds. */
function tierSlotNames(
  runtime: KernelRuntime,
  stepSemaphores: readonly string[] | undefined,
  tier: ResolvedTier,
): readonly string[] {
  const bounds = new Set(
    turnBoundSemaphoreNames(runtime.configs, stepSemaphores),
  );
  return [
    ...new Set(
      tierSemaphoreNames(runtime.configs, tier).filter(
        (name) => !bounds.has(name),
      ),
    ),
  ].sort();
}

interface FittedTier {
  tier: ResolvedTier;
  hold: SlotHold;
}

/** The first tier whose full turn name set is free, with its hold taken. */
function fittingTier(
  runtime: KernelRuntime,
  target: TurnTarget,
  stepSemaphores: readonly string[] | undefined,
): FittedTier | undefined {
  const semaphores = semaphoresFor(runtime.configs);
  for (const tier of target.tiers) {
    const hold = semaphores.tryAcquireHold(
      admittedTurnSemaphoreNames(runtime.configs, stepSemaphores, tier),
    );
    if (hold !== undefined) return { tier, hold };
  }
  return undefined;
}

/**
 * Builds a lease over an acquired full name set: its bounds stay held for
 * the turn while `useTier` swaps the tier-specific harness/subscription slot
 * to the tier actually called, blocking while that slot is full.
 */
function agentSlotLease(
  runtime: KernelRuntime,
  target: TurnTarget,
  stepSemaphores: readonly string[] | undefined,
  fitted: FittedTier,
  notify?: () => void,
): AgentSlotLease {
  const semaphores = semaphoresFor(runtime.configs);
  const combined = fitted.hold;
  let tierHold: SlotHold | undefined;
  let currentNames = tierSlotNames(runtime, stepSemaphores, fitted.tier);
  let split = false;
  let released = false;

  const release = (): void => {
    if (released) return;
    released = true;
    combined.release();
    tierHold?.release();
    tierHold = undefined;
  };

  const useTier = async (tier: ResolvedTier): Promise<void> => {
    if (released) return;
    const nextNames = tierSlotNames(runtime, stepSemaphores, tier);
    if (sameNames(currentNames, nextNames)) return;
    const hadTier = currentNames.length > 0;
    if (!split) {
      combined.releaseNames(currentNames);
      split = true;
    }
    if (tierHold !== undefined) {
      tierHold.release();
      tierHold = undefined;
    }
    currentNames = [];
    if (hadTier) notify?.();
    if (nextNames.length === 0 || released) return;
    const hold = await semaphores.acquireHold(nextNames);
    if (released) {
      hold.release();
      return;
    }
    tierHold = hold;
    currentNames = nextNames;
  };

  return {
    target: admittedTarget(runtime, target, tierIdentity(fitted.tier)),
    release,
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
  return agentSlotLease(runtime, target, stepSemaphores, fitted, notify);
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
  const hold = await semaphores.acquireHold(
    admittedTurnSemaphoreNames(runtime.configs, stepSemaphores, first),
  );
  return agentSlotLease(
    runtime,
    target,
    stepSemaphores,
    { tier: first, hold },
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
