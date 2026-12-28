/** The named-semaphore shapes shared by the kernel and its config layers. */

/** One backpressure rule: queued waiters on the owning semaphore cap `target`'s new starts. */
export interface SemaphoreBackpressureRule {
  /** Declared semaphore whose new starts slow while the owning semaphore queues. */
  target: string;
  /** Queued waiter count that activates pressure (>= 1). */
  triggerAt: number;
  /** Queued waiter count that clears pressure (strictly lower than `triggerAt`, >= 0). */
  releaseAt: number;
  /** Maximum concurrent holders of `target` allowed while pressured; defaults to 1 (always >= 1). */
  limit?: number;
}

/** A backpressure rule with defaults resolved: `limit` is always present. */
export interface NormalizedBackpressureRule {
  /** Declared semaphore whose new starts slow while the owning semaphore queues. */
  target: string;
  /** Queued waiter count that activates pressure (>= 1). */
  triggerAt: number;
  /** Queued waiter count that clears pressure (strictly lower than `triggerAt`, >= 0). */
  releaseAt: number;
  /** Maximum concurrent holders of `target` allowed while pressured (>= 1). */
  limit: number;
}

/** A declared limit: at most `max` holders of `name` at any one time. */
export interface SemaphoreDeclaration {
  name: string;
  max: number;
  /** Optional backpressure rules targeting other declared semaphores. */
  backpressure?: SemaphoreBackpressureRule[];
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
