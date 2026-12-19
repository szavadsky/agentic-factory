/**
 * Runtime semaphore slots for task turns: script-only work holds the script
 * semaphore, while the agentic step, harness, subscription and overall counts
 * are held only while an agent turn actually runs.
 */
import type { Release } from "../core/semaphores-types.js";
import { admittedTarget, tierIdentity } from "./flow-context-targets.js";
import type { AgentGate, TurnTarget } from "./flow-types.js";
import type { KernelRuntime } from "./types.js";
import {
  admittedTurnSemaphoreNames,
  semaphoresFor,
  scriptSemaphoreNames,
} from "./semaphores.js";

/** One agent turn's held semaphores and the target narrowed to that tier. */
interface AgentSlotLease {
  target: TurnTarget;
  release: Release;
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
export function acquireScriptSlot(runtime: KernelRuntime): Promise<Release> {
  return semaphoresFor(runtime.configs).acquire(
    scriptSemaphoreNames(runtime.configs),
  );
}

/**
 * Whether an agent slot is available for some tier: true when the target has
 * no tiers, or when some tier's admission counts are below their caps. Any
 * hold taken while probing is immediately released.
 */
export function agentSlotAvailable(
  runtime: KernelRuntime,
  target: TurnTarget,
  stepSemaphores: readonly string[] | undefined,
): boolean {
  if (target.tiers.length === 0) return true;
  const semaphores = semaphoresFor(runtime.configs);
  for (const tier of target.tiers) {
    const hold = semaphores.tryAcquire(
      admittedTurnSemaphoreNames(runtime.configs, stepSemaphores, tier),
    );
    if (hold !== undefined) {
      hold();
      return true;
    }
  }
  return false;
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
): AgentSlotLease | undefined {
  const semaphores = semaphoresFor(runtime.configs);
  for (const tier of target.tiers) {
    const hold = semaphores.tryAcquire(
      admittedTurnSemaphoreNames(runtime.configs, stepSemaphores, tier),
    );
    if (hold !== undefined) {
      return {
        target: admittedTarget(runtime, target, tierIdentity(tier)),
        release: hold,
      };
    }
  }
  return undefined;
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
): Promise<AgentSlotLease | undefined> {
  if (target.tiers.length === 0) return undefined;
  const lease = tryAcquireAgentSlot(runtime, target, stepSemaphores);
  if (lease !== undefined) return lease;
  const semaphores = semaphoresFor(runtime.configs);
  const first = target.tiers[0]!;
  const hold = await semaphores.acquire(
    admittedTurnSemaphoreNames(runtime.configs, stepSemaphores, first),
  );
  return {
    target: admittedTarget(runtime, target, tierIdentity(first)),
    release: hold,
  };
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

/** Reserves the next ticket on an agent gate, queuing it behind earlier tickets. */
export function reserveAgentTicket(
  gate: AgentGate | undefined,
): number | undefined {
  if (gate === undefined) return undefined;
  const ticket = gate.nextTicket++;
  gate.pending.push(ticket);
  return ticket;
}

/** Drops a reserved ticket from an agent gate when it is still pending. */
export function releaseAgentTicket(
  gate: AgentGate | undefined,
  ticket: number | undefined,
): void {
  if (gate === undefined || ticket === undefined) return;
  const index = gate.pending.indexOf(ticket);
  if (index !== -1) gate.pending.splice(index, 1);
}

/** Invalidates an agent gate by bumping its token and dropping pending tickets. */
export function invalidateAgentGate(gate: AgentGate | undefined): void {
  if (gate === undefined) return;
  gate.open = false;
}
