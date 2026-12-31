import { resourceWaitReasons } from "./lease-resources.js";
import { semaphoreKey } from "./lease-store-backpressure.js";
import type {
  LeaseResourceKind,
  LeaseResourceMinimum,
  LeaseWaitReason,
  MachineResourceSnapshot,
  ReservationOwners,
  ReservedResources,
  SemaphoreRow,
} from "./lease-store-types.js";

export function addWaitReservation<K extends string>(
  reservations: ReservationOwners<K>,
  key: K,
  ownerId: number,
): void {
  const owners = reservations.get(key);
  if (owners === undefined) {
    reservations.set(key, new Set([ownerId]));
    return;
  }
  owners.add(ownerId);
}

export function dropWaitReservations<K extends string>(
  reservations: ReservationOwners<K>,
  ownerId: number,
): void {
  for (const [key, owners] of reservations) {
    owners.delete(ownerId);
    if (owners.size === 0) reservations.delete(key);
  }
}

/** Keys reserved by any waiter other than `ownerId`. */
export function reservedKeysFor<K extends string>(
  reservations: ReservationOwners<K>,
  ownerId: number,
): Set<K> {
  const keys = new Set<K>();
  for (const [key, owners] of reservations) {
    for (const owner of owners) {
      if (owner !== ownerId) {
        keys.add(key);
        break;
      }
    }
  }
  return keys;
}

/** Evaluates semaphore and resource blockers for a waiting lease request. */
export function evaluateWaitReasons(
  sems: readonly SemaphoreRow[],
  minimum: LeaseResourceMinimum | undefined,
  heldCounts: ReadonlyMap<string, number>,
  heldAllSlots: ReadonlySet<string>,
  effectiveMax: ReadonlyMap<string, number>,
  reserved: ReadonlySet<string>,
  drained: ReadonlySet<string>,
  resources: MachineResourceSnapshot | undefined,
  reservedTotals: ReservedResources,
  reservedResources: ReadonlySet<LeaseResourceKind>,
): LeaseWaitReason[] {
  const reasons: LeaseWaitReason[] = [];
  for (const sem of sems) {
    const key = semaphoreKey(sem.scope, sem.name);
    const held = heldCounts.get(key) ?? 0;
    const limit = effectiveMax.get(key) ?? sem.max;
    const reservedByStarved = reserved.has(key);
    const exclusiveHeld = heldAllSlots.has(key);
    const draining = drained.has(key);
    const waitsForEmpty = sem.all_slots === 1 && held > 0;
    if (
      reservedByStarved ||
      exclusiveHeld ||
      draining ||
      waitsForEmpty ||
      held >= limit
    ) {
      reasons.push({
        kind: "semaphore",
        scope: sem.scope,
        name: sem.name,
        held: exclusiveHeld ? Math.max(held, limit) : held,
        limit,
        ...(reservedByStarved ? { reservedByStarved: true } : {}),
      });
    }
  }
  if (resources !== undefined) {
    reasons.push(
      ...resourceWaitReasons(
        minimum,
        resources,
        reservedTotals,
        reservedResources,
      ),
    );
  }
  return reasons;
}

/** Selects semaphores in the smallest (highest-priority) tier. */
export function highestTierSemaphores(
  sems: readonly SemaphoreRow[],
): SemaphoreRow[] {
  let highestTier: number | undefined;
  for (const sem of sems) {
    if (highestTier === undefined || sem.tier < highestTier) {
      highestTier = sem.tier;
    }
  }
  const tier = highestTier;
  return tier === undefined ? [] : sems.filter((sem) => sem.tier === tier);
}

/** Reserves highest-tier semaphores and positive resources requested by a starved waiter. */
export function reserveBlockedRequest(
  sems: readonly SemaphoreRow[],
  reasons: readonly LeaseWaitReason[],
  reserved: ReservationOwners<string>,
  reservedResources: ReservationOwners<LeaseResourceKind>,
  ownerId: number,
): void {
  for (const sem of highestTierSemaphores(sems)) {
    addWaitReservation(reserved, semaphoreKey(sem.scope, sem.name), ownerId);
  }
  for (const reason of reasons) {
    if (reason.kind !== "semaphore" && reason.required > 0) {
      addWaitReservation(reservedResources, reason.kind, ownerId);
    }
  }
}

/** Reserves highest-tier semaphores of a waiting all-slots lease so later peers drain behind it. */
export function reserveDrainingRequest(
  sems: readonly SemaphoreRow[],
  drained: ReservationOwners<string>,
  ownerId: number,
): void {
  if (!sems.some((sem) => sem.all_slots === 1)) return;
  for (const sem of highestTierSemaphores(sems)) {
    addWaitReservation(drained, semaphoreKey(sem.scope, sem.name), ownerId);
  }
}
