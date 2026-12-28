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

/** Counts held slots on each all-slots semaphore supplied by covering outer leases. */
export function coveringHeldCounts(
  sems: readonly SemaphoreRow[],
  coveringIds: ReadonlySet<number> | undefined,
  heldKeysByLease: ReadonlyMap<number, ReadonlySet<string>>,
): Map<string, number> {
  const counts = new Map<string, number>();
  if (coveringIds === undefined) return counts;
  for (const sem of sems) {
    if (sem.all_slots !== 1) continue;
    const key = semaphoreKey(sem.scope, sem.name);
    let held = 0;
    for (const id of coveringIds) {
      if (heldKeysByLease.get(id)?.has(key)) held += 1;
    }
    if (held > 0) counts.set(key, held);
  }
  return counts;
}

/** Evaluates semaphore and resource blockers for a waiting lease request. */
export function evaluateWaitReasons(
  sems: readonly SemaphoreRow[],
  minimum: LeaseResourceMinimum | undefined,
  heldCounts: ReadonlyMap<string, number>,
  heldAllSlots: ReadonlySet<string>,
  coveringHeld: ReadonlyMap<string, number>,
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
    const covered = sem.all_slots === 1 ? (coveringHeld.get(key) ?? 0) : 0;
    const effectiveHeld = Math.max(0, held - covered);
    const limit = effectiveMax.get(key) ?? sem.max;
    const reservedByStarved = reserved.has(key);
    const exclusiveHeld = heldAllSlots.has(key);
    const draining = drained.has(key);
    const waitsForEmpty = sem.all_slots === 1 && effectiveHeld > 0;
    if (
      reservedByStarved ||
      exclusiveHeld ||
      draining ||
      waitsForEmpty ||
      effectiveHeld >= limit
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

/** Reserves every semaphore and positive resource requested by a starved waiter. */
export function reserveBlockedRequest(
  sems: readonly SemaphoreRow[],
  reasons: readonly LeaseWaitReason[],
  reserved: ReservationOwners<string>,
  reservedResources: ReservationOwners<LeaseResourceKind>,
  ownerId: number,
): void {
  for (const sem of sems) {
    addWaitReservation(reserved, semaphoreKey(sem.scope, sem.name), ownerId);
  }
  for (const reason of reasons) {
    if (reason.kind !== "semaphore" && reason.required > 0) {
      addWaitReservation(reservedResources, reason.kind, ownerId);
    }
  }
}

/** Reserves every semaphore of a waiting all-slots lease so later peers drain behind it. */
export function reserveDrainingRequest(
  sems: readonly SemaphoreRow[],
  drained: ReservationOwners<string>,
  ownerId: number,
): void {
  if (!sems.some((sem) => sem.all_slots === 1)) return;
  for (const sem of sems) {
    addWaitReservation(drained, semaphoreKey(sem.scope, sem.name), ownerId);
  }
}
