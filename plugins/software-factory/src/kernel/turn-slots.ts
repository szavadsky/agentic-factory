/**
 * Machine-wide turn slots: script-only work holds the script lease, while the
 * agentic step, harness, subscription and overall counts are held by a turn's
 * store lease from the moment a tier fits until the turn switches back to
 * script work or disposes.
 */
import { readLeaseStoreStatus } from "../core/lease-store.js";
import type { Lease } from "../core/lease-store-types.js";
import type { Release } from "../core/semaphores-types.js";
import { admittedTarget, tierIdentity } from "./flow-context-targets.js";
import type {
  AgentGate,
  AgentSlotLease,
  ResolvedTier,
  TurnTarget,
} from "./flow-types.js";
import { hasStopFile } from "./launch-bounds.js";
import {
  scriptSemaphoreNames,
  tierSemaphoreNames,
  turnBoundSemaphoreNames,
} from "./semaphores.js";
import {
  acquireTurnLease,
  endedByStop,
  tryAcquireScriptLease,
  tryAcquireTurnLease,
  turnLeaseNeeded,
  turnLeaseRequests,
} from "./turn-leases.js";
import type {
  ScriptSlotOptions,
  TurnLeaseOptions,
} from "./turn-leases-types.js";
import type { KernelRuntime } from "./types.js";

/** One distinct sorted name list. */
function distinctSorted(names: readonly string[]): readonly string[] {
  return [...new Set(names)].sort();
}

/** All semaphore names a tier call holds: turn bounds plus its tier names. */
function fullNames(
  bounds: readonly string[],
  tier: ResolvedTier,
  runtime: KernelRuntime,
): readonly string[] {
  return distinctSorted([
    ...bounds,
    ...tierSemaphoreNames(runtime.configs, tier),
  ]);
}

function namesKey(names: readonly string[]): string {
  return names.join("\0");
}

function mergedOptions(
  base: TurnLeaseOptions,
  extra: TurnLeaseOptions | undefined,
): TurnLeaseOptions {
  return { ...base, ...extra };
}

/** The tiers a target may take now: a session-holding one only its held leg. */
function offeredTiers(target: TurnTarget): readonly ResolvedTier[] {
  return target.sessionHeld ? target.tiers.slice(0, 1) : target.tiers;
}

/**
 * One agent turn's lease handle. Holds the chosen tier's full lease while the
 * turn lives and swaps it all-or-nothing for another tier: release, then take
 * now or wait in the store queue.
 */
function agentSlotLease(
  runtime: KernelRuntime,
  target: TurnTarget,
  initialTier: ResolvedTier,
  bounds: readonly string[],
  initialLease: Lease | undefined,
  options: TurnLeaseOptions,
  notify?: () => void,
): AgentSlotLease {
  let current: Lease | undefined = initialLease;
  let currentKey =
    initialLease === undefined
      ? undefined
      : namesKey(fullNames(bounds, initialTier, runtime));
  let released = false;

  const releaseCurrent = (wake: boolean): void => {
    const had = current !== undefined || currentKey !== undefined;
    current?.releaseSync();
    current = undefined;
    currentKey = undefined;
    if (wake && had) notify?.();
  };

  const tryUseTier = async (
    tier: ResolvedTier,
    useOptions?: TurnLeaseOptions,
  ): Promise<boolean> => {
    if (released) return false;
    const names = fullNames(bounds, tier, runtime);
    const key = namesKey(names);
    if (currentKey === key) return true;
    releaseCurrent(true);
    if (!turnLeaseNeeded(runtime, names)) {
      currentKey = key;
      return true;
    }
    const lease = await tryAcquireTurnLease(
      runtime,
      names,
      mergedOptions(options, useOptions),
    );
    if (released) {
      lease?.releaseSync();
      return false;
    }
    if (lease === undefined) return false;
    current = lease;
    currentKey = key;
    return true;
  };

  const useTier = async (
    tier: ResolvedTier,
    signal?: AbortSignal,
    useOptions?: TurnLeaseOptions,
  ): Promise<void> => {
    if (released) return;
    const names = fullNames(bounds, tier, runtime);
    const key = namesKey(names);
    if (currentKey === key) return;
    releaseCurrent(true);
    if (!turnLeaseNeeded(runtime, names)) {
      currentKey = key;
      return;
    }
    const merged = mergedOptions(options, useOptions);
    const lease = await endedByStop(
      runtime,
      signal ?? merged.signal,
      (waitSignal) =>
        acquireTurnLease(runtime, names, { ...merged, signal: waitSignal }),
    );
    if (released) {
      lease?.releaseSync();
      return;
    }
    current = lease;
    currentKey = lease === undefined ? undefined : key;
  };

  const release = (): void => {
    if (released) return;
    released = true;
    releaseCurrent(false);
  };

  return {
    target: admittedTarget(runtime, target, tierIdentity(initialTier)),
    release,
    tryUseTier,
    useTier,
    currentLease: () => current,
  };
}

/**
 * Tries to take the machine-wide lease for the first tier that fits now,
 * narrowing the target to that tier's tail. Undefined when every tier is busy.
 */
export async function tryAcquireAgentSlot(
  runtime: KernelRuntime,
  target: TurnTarget,
  stepSemaphores: readonly string[] | undefined,
  options: TurnLeaseOptions = {},
  notify?: () => void,
): Promise<AgentSlotLease | undefined> {
  if (target.tiers.length === 0) return undefined;
  const bounds = distinctSorted(
    turnBoundSemaphoreNames(runtime.configs, stepSemaphores),
  );
  for (const tier of offeredTiers(target)) {
    const names = fullNames(bounds, tier, runtime);
    if (!turnLeaseNeeded(runtime, names)) {
      return agentSlotLease(
        runtime,
        target,
        tier,
        bounds,
        undefined,
        options,
        notify,
      );
    }
    const lease = await tryAcquireTurnLease(runtime, names, options);
    if (lease !== undefined) {
      return agentSlotLease(
        runtime,
        target,
        tier,
        bounds,
        lease,
        options,
        notify,
      );
    }
    if (hasStopFile(runtime) || options.signal?.aborted) return undefined;
  }
  return undefined;
}

/**
 * The first tier whose lease is available now, or undefined when every tier in
 * the chain is busy. Any probe lease is released again.
 */
export async function availableAgentTier(
  runtime: KernelRuntime,
  target: TurnTarget,
  stepSemaphores: readonly string[] | undefined,
  options: TurnLeaseOptions = {},
): Promise<ResolvedTier | undefined> {
  const slot = await tryAcquireAgentSlot(runtime, target, stepSemaphores, {
    ...options,
    writeLeaseFile: false,
    heartbeatTtlMs: false,
  });
  if (slot === undefined) return undefined;
  const tier = slot.target.tiers[0]!;
  slot.release();
  return tier;
}

/**
 * Takes the lease for the first tier that fits now, or queues on the first
 * tier's full set until it is granted; the target narrows to that tier's tail.
 */
export async function acquireAgentSlot(
  runtime: KernelRuntime,
  target: TurnTarget,
  stepSemaphores: readonly string[] | undefined,
  options: TurnLeaseOptions = {},
  notify?: () => void,
): Promise<AgentSlotLease | undefined> {
  if (target.tiers.length === 0) return undefined;
  const immediate = await tryAcquireAgentSlot(
    runtime,
    target,
    stepSemaphores,
    options,
    notify,
  );
  if (immediate !== undefined) return immediate;
  const bounds = distinctSorted(
    turnBoundSemaphoreNames(runtime.configs, stepSemaphores),
  );
  const first = target.tiers[0]!;
  const names = fullNames(bounds, first, runtime);
  if (!turnLeaseNeeded(runtime, names)) {
    return agentSlotLease(
      runtime,
      target,
      first,
      bounds,
      undefined,
      options,
      notify,
    );
  }
  const lease = await endedByStop(runtime, options.signal, (signal) =>
    acquireTurnLease(runtime, names, { ...options, signal }),
  );
  return agentSlotLease(runtime, target, first, bounds, lease, options, notify);
}

/**
 * A lazy agent slot narrowed to the first tier: it takes its lease in the
 * store queue when the chain picks or waits for a tier, so the turn's own
 * wait log, wait limit and STOP handling apply to that wait.
 */
export function waitingAgentSlot(
  runtime: KernelRuntime,
  target: TurnTarget,
  stepSemaphores: readonly string[] | undefined,
  options: TurnLeaseOptions = {},
  notify?: () => void,
): AgentSlotLease {
  const bounds = distinctSorted(
    turnBoundSemaphoreNames(runtime.configs, stepSemaphores),
  );
  return agentSlotLease(
    runtime,
    target,
    target.tiers[0]!,
    bounds,
    undefined,
    options,
    notify,
  );
}

function scriptReserveExhausted(
  runtime: KernelRuntime,
  names: readonly string[],
): boolean {
  const request = turnLeaseRequests(runtime, names)[0];
  if (request === undefined) return false;
  const reserve = Math.floor(request.max / 4);
  if (reserve <= 0) return false;
  const status = readLeaseStoreStatus({});
  const held = status.holds.filter((hold) =>
    hold.semaphores.some(
      (sem) => sem.scope === request.scope && sem.name === request.name,
    ),
  ).length;
  return held >= request.max - reserve;
}

/** Whether the script semaphore needs a store lease at all. */
export function scriptLeaseNeeded(runtime: KernelRuntime): boolean {
  return turnLeaseNeeded(runtime, scriptSemaphoreNames(runtime.configs));
}

/**
 * Takes the script lease now or says no, keeping the last quarter of the
 * script limit free for progress work when requested.
 */
export async function tryAcquireScriptSlot(
  runtime: KernelRuntime,
  options: ScriptSlotOptions = {},
): Promise<Lease | undefined> {
  if (!scriptLeaseNeeded(runtime)) return undefined;
  const names = scriptSemaphoreNames(runtime.configs);
  if (options.reserveForProgress && scriptReserveExhausted(runtime, names)) {
    return undefined;
  }
  return tryAcquireScriptLease(runtime, options);
}

/** Releases a lease or slot callback, waking dispatch only when one was held. */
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
