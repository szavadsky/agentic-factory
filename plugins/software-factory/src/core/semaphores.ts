/**
 * Named counting semaphores: a holder takes one count from each distinct name
 * it references, every name at once, so a multi-name holder can never be
 * granted half its set. This is one kernel's own admission of agent turns and
 * script work; the machine-wide limits, and every gate, go through leases.
 */

import { BackpressureState } from "./semaphore-backpressure.js";
import type {
  Release,
  SemaphoreDeclaration,
  SlotHold,
} from "./semaphores-types.js";

interface Waiter {
  names: readonly string[];
  resolve: (release: SlotHold) => void;
}

/** Why a queued `acquire` was dropped: the caller's signal aborted while it waited. */
export class AcquireAborted extends Error {
  constructor() {
    super("semaphore wait aborted");
    this.name = "AcquireAborted";
  }
}

/**
 * Validates a whole declaration set and builds its name-to-max map.
 *
 * Throws on the first problem found (empty name, non-positive-integer max,
 * or a name declared twice) without touching any existing pool, so callers
 * can validate a new set before committing to it.
 */
function declarationMap(
  declarations: readonly SemaphoreDeclaration[],
): Map<string, number> {
  const map = new Map<string, number>();
  for (const declaration of declarations) {
    const { name, max } = declaration;
    if (name === "") throw new Error("a semaphore needs a non-empty name");
    if (!Number.isInteger(max) || max < 1) {
      throw new Error(
        `semaphore "${name}" needs a positive integer max, got ${max}`,
      );
    }
    if (map.has(name)) {
      throw new Error(`semaphore "${name}" is declared twice`);
    }
    map.set(name, max);
  }
  return map;
}

export class Semaphores {
  private readonly max: Map<string, number>;
  private readonly backpressure: BackpressureState;
  private readonly inUse = new Map<string, number>();
  private readonly pressureReleaseListeners = new Set<() => void>();
  /**
   * Waiters in arrival order. A waiter blocked on one full semaphore must not
   * hold up waiters whose own set fits: script and agent pools share this
   * queue, and strict head-of-line blocking deadlocks across those pools.
   */
  private readonly waiting: Waiter[] = [];

  constructor(declarations: readonly SemaphoreDeclaration[]) {
    const max = declarationMap(declarations);
    this.backpressure = new BackpressureState(
      declarations,
      new Set(max.keys()),
    );
    this.max = max;
  }

  /**
   * Updates the pool's limits and backpressure rules to a new declaration set,
   * in place.
   *
   * The whole set is validated first, so a bad set throws before anything
   * changes and the pool is left unchanged. Each declared name's max is
   * then updated (adding names that were not declared before) and queued
   * waiters are pumped, since a raised max or cleared pressure may let some
   * now fit. Where in-use counts sit above a lowered max, the existing `take`
   * check (`held >= effectiveLimit`) blocks new grants until holders release
   * down to it without stopping running holders.
   *
   * Names no longer declared keep their last max rather than being
   * dropped: their live holders still need to release against a known
   * limit, and their queued waiters must be able to drain, instead of
   * both being orphaned from a pool that no longer knows their name.
   */
  public retune(declarations: readonly SemaphoreDeclaration[]): void {
    const next = declarationMap(declarations);
    const mergedNames = new Set([...this.max.keys(), ...next.keys()]);
    const droppedActive = this.backpressure.retune(declarations, mergedNames);
    for (const [name, max] of next) this.max.set(name, max);
    this.pump(droppedActive);
  }

  /** Counts currently held under `name`; zero for a name nobody holds. */
  public held(name: string): number {
    return this.inUse.get(name) ?? 0;
  }

  /** Waiters currently queued for `name`; zero when none wait. */
  public queued(name: string): number {
    let count = 0;
    for (const waiter of this.waiting) {
      if (waiter.names.includes(name)) count += 1;
    }
    return count;
  }

  /** Configured maximum for `name`, or undefined if it is not declared. */
  public limit(name: string): number | undefined {
    return this.max.get(name);
  }

  /**
   * Current effective limit for `name` after applying active backpressure rules
   * (always at least 1), or undefined if `name` is not declared.
   */
  public effectiveLimit(name: string): number | undefined {
    const max = this.max.get(name);
    if (max === undefined) return undefined;
    return this.backpressure.effectiveLimit(name, max);
  }

  /** Subscribes to backpressure-release transitions; returns an unsubscribe function. */
  public onBackpressureRelease(listener: () => void): () => void {
    this.pressureReleaseListeners.add(listener);
    return () => {
      this.pressureReleaseListeners.delete(listener);
    };
  }

  /** Takes every distinct name's count without waiting, or nothing at all. */
  public tryAcquire(names: readonly string[]): Release | undefined {
    return this.tryAcquireHold(names)?.release;
  }

  /** Takes every distinct name's count without waiting, with per-name release. */
  public tryAcquireHold(names: readonly string[]): SlotHold | undefined {
    return this.take(this.distinct(names));
  }

  /**
   * Waits for every distinct name to have a free count, then takes them
   * together. A name repeated in `names` costs one count, so a holder that
   * reaches one semaphore through its step, subscription and harness still
   * takes a single count. An aborted `signal` drops a queued wait, rejecting
   * with `AcquireAborted`; a grant already made is the caller's to release.
   */
  public acquire(
    names: readonly string[],
    signal?: AbortSignal,
  ): Promise<Release> {
    return this.acquireHold(names, signal).then((hold) => hold.release);
  }

  /** Waits for every distinct name's count together, returning a hold that can release names individually. */
  public acquireHold(
    names: readonly string[],
    signal?: AbortSignal,
  ): Promise<SlotHold> {
    const distinct = this.distinct(names);
    if (signal?.aborted) return Promise.reject(new AcquireAborted());
    const hold = this.take(distinct);
    if (hold !== undefined) return Promise.resolve(hold);
    return new Promise((resolve, reject) => {
      const waiter: Waiter = {
        names: distinct,
        resolve: (granted) => {
          signal?.removeEventListener("abort", onAbort);
          resolve(granted);
        },
      };
      const onAbort = (): void => {
        const at = this.waiting.indexOf(waiter);
        if (at < 0) return;
        this.waiting.splice(at, 1);
        reject(new AcquireAborted());
        this.pump();
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.waiting.push(waiter);
      this.refreshBackpressure();
    });
  }

  /** The distinct names, sorted so logs and multi-name sets are stable. */
  private distinct(names: readonly string[]): string[] {
    const distinct = [...new Set(names)].sort();
    for (const name of distinct) {
      if (!this.max.has(name)) {
        throw new Error(`no semaphore named "${name}" is declared`);
      }
    }
    return distinct;
  }

  private take(names: readonly string[]): SlotHold | undefined {
    if (names.some((name) => this.held(name) >= this.effectiveLimit(name)!)) {
      return undefined;
    }
    const held = new Set(names);
    for (const name of held) this.inUse.set(name, this.held(name) + 1);
    const releaseNames = (subset: Iterable<string>): void => {
      let released = false;
      for (const name of subset) {
        if (!held.delete(name)) continue;
        this.inUse.set(name, this.held(name) - 1);
        released = true;
      }
      if (released) this.pump();
    };
    return {
      release: () => {
        if (held.size > 0) releaseNames([...held]);
      },
      releaseNames,
    };
  }

  private refreshBackpressure(): boolean {
    return this.backpressure.refresh((name) => this.queued(name)).released;
  }

  private notifyBackpressureRelease(): void {
    if (this.pressureReleaseListeners.size === 0) return;
    for (const listener of [...this.pressureReleaseListeners]) {
      listener();
    }
  }

  /**
   * Grants every waiter whose full set fits, oldest first. Refreshes
   * backpressure hysteresis whenever the queue changes so released pressure
   * wakes blocked target waiters immediately.
   */
  private pump(initialReleased = false): void {
    let released = this.refreshBackpressure() || initialReleased;
    let at = 0;
    while (at < this.waiting.length) {
      const waiter = this.waiting[at]!;
      const hold = this.take(waiter.names);
      if (hold === undefined) {
        at += 1;
        continue;
      }
      this.waiting.splice(at, 1);
      released = this.refreshBackpressure() || released;
      waiter.resolve(hold);
      at = 0;
    }
    if (released) this.notifyBackpressureRelease();
  }
}
