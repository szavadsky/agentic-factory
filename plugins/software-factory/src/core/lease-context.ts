/** The machine-wide lease active in this async context, if any. */
import { AsyncLocalStorage } from "node:async_hooks";
import type { LeaseHolder } from "./lease-context-types.js";
import type { Lease } from "./lease-store-types.js";

/** A holder whose lease the owning slot can swap and clear. */
export class MutableLeaseHolder implements LeaseHolder {
  private lease: Lease | undefined;

  get(): Lease | undefined {
    return this.lease;
  }

  set(lease: Lease | undefined): void {
    this.lease = lease;
  }

  clear(lease: Lease): void {
    if (this.lease === lease) this.lease = undefined;
  }
}

const active = new AsyncLocalStorage<LeaseHolder>();

/** Runs `fn` with `holder` as the lease its children and nested leases see. */
export function runInLeaseHolder<T>(holder: LeaseHolder, fn: () => T): T {
  return active.run(holder, fn);
}

/** Runs `fn` with one lease active; undefined keeps any enclosing context. */
export function runWithLeaseContext<T>(
  lease: Lease | undefined,
  fn: () => T,
): T {
  return lease === undefined ? fn() : active.run({ get: () => lease }, fn);
}

/** The lease active in this async context, if any. */
export function currentLease(): Lease | undefined {
  return active.getStore()?.get();
}

/** Lineage tokens a nested lease request should honour, beyond inherited env. */
export function currentLeaseTokens(): readonly string[] {
  return currentLease()?.lineageTokens ?? [];
}

/** Environment exposing the active lease to spawned children. */
export function currentLeaseEnv(): Record<string, string> {
  return currentLease()?.env() ?? {};
}
