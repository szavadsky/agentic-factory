import { describe, expect, it } from "bun:test";
import path from "node:path";
import { unionResourceMinimums } from "../../src/core/lease-resources.js";
import {
  acquireLease,
  LeaseAbortedError,
  LeaseWaitTimeoutError,
  readLeaseStoreStatus,
} from "../../src/core/lease-store.js";
import type { LeaseResourceMinimum } from "../../src/core/lease-store-types.js";
import { makeTmp } from "../helpers/tmp.js";

const tick = (ms = 20): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

describe("lease store union resource sampling", () => {
  it("merges the positive resource kinds requested by waiting rows", () => {
    expect(
      unionResourceMinimums([{ cores: 2 }, { memoryMb: 64 }, undefined]),
    ).toEqual({ cores: 2, memoryMb: 64 });
    expect(unionResourceMinimums([undefined])).toBeUndefined();
  });

  it("samples waiting rows' kinds and grants disjoint work on a free semaphore", async () => {
    const dbPath = path.join(makeTmp("lease-union-"), "leases.sqlite");
    const abort = new AbortController();
    const seen: (LeaseResourceMinimum | undefined)[] = [];
    const snapshotFor = (minimum: LeaseResourceMinimum | undefined) => ({
      totalCores: 8,
      totalMemoryMb: 16_384,
      freeCores: 8,
      freeCpuPercent: 100,
      ...(minimum?.memoryMb !== undefined ? { freeMemoryMb: 1 } : {}),
    });
    const high = acquireLease(
      {
        semaphores: [{ name: "shared", max: 8, declaredIn: "local.yaml" }],
        minimum: { memoryMb: 64 },
        priority: 1,
        waitLimitMs: 5_000,
      },
      {
        dbPath,
        pollMs: 10,
        signal: abort.signal,
        resources: snapshotFor,
      },
    );
    const highSettled = high.catch((error: unknown) => error);
    for (let i = 0; i < 200; i += 1) {
      if (readLeaseStoreStatus({ dbPath }).waiting.length === 1) break;
      await tick(10);
    }
    expect(readLeaseStoreStatus({ dbPath }).waiting).toHaveLength(1);
    const low = await acquireLease(
      {
        semaphores: [{ name: "shared", max: 8, declaredIn: "local.yaml" }],
        minimum: { cores: 0.01 },
        priority: 9,
        waitLimitMs: 1_000,
      },
      {
        dbPath,
        pollMs: 10,
        resources: (minimum) => {
          seen.push(minimum);
          return snapshotFor(minimum);
        },
      },
    );
    expect(seen.some((m) => m?.memoryMb === 64 && m?.cores === 0.01)).toBe(
      true,
    );
    await low.release();
    abort.abort();
    expect(await highSettled).toBeInstanceOf(LeaseAbortedError);
  });

  it("keeps a higher-priority waiter reserved when an earlier snapshot misses its resource kind", async () => {
    const dbPath = path.join(makeTmp("lease-union-reserved-"), "leases.sqlite");
    const holder = await acquireLease(
      {
        semaphores: [{ name: "shared", max: 1, declaredIn: "local.yaml" }],
        priority: 0,
        waitLimitMs: 1_000,
      },
      { dbPath, pollMs: 10 },
    );
    let samplingStarted = false;
    let finishSample!: () => void;
    const sampleGate = new Promise<void>((resolve) => {
      finishSample = resolve;
    });
    const low = acquireLease(
      {
        semaphores: [{ name: "shared", max: 1, declaredIn: "local.yaml" }],
        minimum: { cores: 0.01 },
        priority: 9,
        waitLimitMs: 500,
      },
      {
        dbPath,
        pollMs: 10,
        resources: async () => {
          samplingStarted = true;
          await sampleGate;
          return {
            totalCores: 8,
            totalMemoryMb: 16_384,
            freeCores: 8,
            freeCpuPercent: 100,
          };
        },
      },
    ).catch((error: unknown) => error);
    for (let i = 0; i < 200; i += 1) {
      if (samplingStarted) break;
      await tick(10);
    }
    expect(samplingStarted).toBe(true);

    const waitingBefore = readLeaseStoreStatus({ dbPath }).waiting.length;
    const highAbort = new AbortController();
    const high = acquireLease(
      {
        semaphores: [{ name: "shared", max: 1, declaredIn: "local.yaml" }],
        minimum: { memoryMb: 64 },
        priority: 1,
        waitLimitMs: 5_000,
      },
      {
        dbPath,
        pollMs: 5_000,
        signal: highAbort.signal,
        resources: () => ({
          totalCores: 8,
          totalMemoryMb: 16_384,
          freeCores: 8,
          freeCpuPercent: 100,
          freeMemoryMb: 16_384,
        }),
      },
    ).catch((error: unknown) => error);
    for (let i = 0; i < 100; i += 1) {
      if (readLeaseStoreStatus({ dbPath }).waiting.length > waitingBefore)
        break;
      await tick(10);
    }
    expect(readLeaseStoreStatus({ dbPath }).waiting.length).toBeGreaterThan(
      waitingBefore,
    );

    await holder.release();
    finishSample();

    expect(await low).toBeInstanceOf(LeaseWaitTimeoutError);
    for (let i = 0; i < 50; i += 1) {
      if (readLeaseStoreStatus({ dbPath }).waiting.length === 1) break;
      await tick(10);
    }
    expect(readLeaseStoreStatus({ dbPath }).waiting).toHaveLength(1);
    highAbort.abort();
    expect(await high).toBeInstanceOf(LeaseAbortedError);
  });

  it("serves waiters in priority order when no resource snapshots are provided", async () => {
    const dbPath = path.join(
      makeTmp("lease-unsampled-order-"),
      "leases.sqlite",
    );
    const holder = await acquireLease(
      {
        semaphores: [{ name: "shared", max: 1, declaredIn: "local.yaml" }],
        priority: 0,
        waitLimitMs: 1_000,
      },
      { dbPath, pollMs: 10 },
    );
    const high = acquireLease(
      {
        semaphores: [{ name: "shared", max: 1, declaredIn: "local.yaml" }],
        priority: 1,
        waitLimitMs: 5_000,
      },
      { dbPath, pollMs: 10 },
    );
    for (let i = 0; i < 200; i += 1) {
      if (readLeaseStoreStatus({ dbPath }).waiting.length === 1) break;
      await tick(10);
    }
    expect(readLeaseStoreStatus({ dbPath }).waiting).toHaveLength(1);
    const lowAbort = new AbortController();
    const low = acquireLease(
      {
        semaphores: [{ name: "shared", max: 1, declaredIn: "local.yaml" }],
        priority: 9,
        waitLimitMs: 60_000,
      },
      { dbPath, pollMs: 10, signal: lowAbort.signal },
    ).catch((error: unknown) => error);
    for (let i = 0; i < 200; i += 1) {
      if (readLeaseStoreStatus({ dbPath }).waiting.length === 2) break;
      await tick(10);
    }
    expect(readLeaseStoreStatus({ dbPath }).waiting).toHaveLength(2);

    await holder.release();
    const highLease = await high;
    expect(readLeaseStoreStatus({ dbPath }).waiting).toHaveLength(1);
    lowAbort.abort();
    expect(await low).toBeInstanceOf(LeaseAbortedError);
    await highLease.release();
  });
});
