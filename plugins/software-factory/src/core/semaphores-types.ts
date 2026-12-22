/** The named-semaphore shapes shared by the kernel and its config layers. */

/** A declared limit: at most `max` holders of `name` at any one time. */
export interface SemaphoreDeclaration {
  name: string;
  max: number;
}

/** Returns one holder's counts; a second call is a no-op. */
export type Release = () => void;

/** A hold on one or more slots: `release` drops the whole hold, while `releaseNames` releases only the still-held subset of the names given. */
export interface SlotHold {
  release: Release;
  releaseNames(names: Iterable<string>): void;
}

/** A per-name snapshot of a timed-out wait: how many were held against the configured max. */
export interface AcquireTimeoutEntry {
  name: string;
  held: number;
  max: number;
}
