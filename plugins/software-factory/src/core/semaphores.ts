/**
 * Named counting semaphores: a holder takes one count from each distinct name
 * it references, every name at once, so a multi-name holder can never be
 * granted half its set.
 */

import type { Release, SemaphoreDeclaration } from "./semaphores-types.js";

interface Waiter {
  names: readonly string[];
  resolve: (release: Release) => void;
}

/** Why a queued `acquire` was dropped: the caller's signal aborted while it waited. */
export class AcquireAborted extends Error {
  constructor() {
    super("semaphore wait aborted");
    this.name = "AcquireAborted";
  }
}

export class Semaphores {
  private readonly max = new Map<string, number>();
  private readonly inUse = new Map<string, number>();
  /**
   * Waiters in arrival order. A waiter blocked on one full semaphore must not
   * hold up waiters whose own set fits: script and agent pools share this
   * queue, and strict head-of-line blocking deadlocks across those pools.
   */
  private readonly waiting: Waiter[] = [];

  constructor(declarations: readonly SemaphoreDeclaration[]) {
    for (const declaration of declarations) {
      const { name, max } = declaration;
      if (name === "") throw new Error("a semaphore needs a non-empty name");
      if (!Number.isInteger(max) || max < 1) {
        throw new Error(
          `semaphore "${name}" needs a positive integer max, got ${max}`,
        );
      }
      if (this.max.has(name)) {
        throw new Error(`semaphore "${name}" is declared twice`);
      }
      this.max.set(name, max);
    }
  }

  /** Counts currently held under `name`; zero for a name nobody holds. */
  public held(name: string): number {
    return this.inUse.get(name) ?? 0;
  }

  /** Configured maximum for `name`, or undefined if it is not declared. */
  public limit(name: string): number | undefined {
    return this.max.get(name);
  }

  /** Takes every distinct name's count without waiting, or nothing at all. */
  public tryAcquire(names: readonly string[]): Release | undefined {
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
    const distinct = this.distinct(names);
    if (signal?.aborted) return Promise.reject(new AcquireAborted());
    const release = this.take(distinct);
    if (release !== undefined) return Promise.resolve(release);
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

  private take(names: readonly string[]): Release | undefined {
    for (const name of names) {
      if (this.held(name) >= this.max.get(name)!) return undefined;
    }
    for (const name of names) this.inUse.set(name, this.held(name) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      for (const name of names) this.inUse.set(name, this.held(name) - 1);
      this.pump();
    };
  }

  /** Grants every waiter whose full set fits, oldest first. */
  private pump(): void {
    let at = 0;
    while (at < this.waiting.length) {
      const waiter = this.waiting[at]!;
      const release = this.take(waiter.names);
      if (release === undefined) {
        at += 1;
        continue;
      }
      this.waiting.splice(at, 1);
      waiter.resolve(release);
      at = 0;
    }
  }
}
