import type { ReservationOwners } from "./lease-store-types.js";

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
