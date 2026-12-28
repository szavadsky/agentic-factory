import { describe, expect, it } from "bun:test";
import path from "node:path";
import {
  acquireLease,
  LeaseAbortedError,
  LeaseWaitTimeoutError,
  readLeaseStoreStatus,
} from "../../src/core/lease-store.js";
import { makeTmp } from "../helpers/tmp.js";

const tick = (ms = 20): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

describe("lease store unsampled resource ordering", () => {
  it("keeps a higher-priority waiter blocked only for an unsampled resource ahead of a lower-priority waiter", async () => {
    const snapshots = {
      totalCores: 8,
      totalMemoryMb: 16_384,
      freeCores: 8,
      freeCpuPercent: 100,
    };
    const semaphore = {
      name: "shared",
      max: 1,
      declaredIn: "local.yaml",
    };
    for (const lowMinimum of [{ cores: 0.01 }, undefined] as const) {
      const dbPath = path.join(
        makeTmp("lease-unsampled-order-"),
        "leases.sqlite",
      );
      const abort = new AbortController();
      const high = acquireLease(
        {
          semaphores: [semaphore],
          minimum: { memoryMb: 64 },
          priority: 1,
          waitLimitMs: 5_000,
        },
        {
          dbPath,
          pollMs: 10,
          signal: abort.signal,
          resources: () => snapshots,
        },
      );
      const highSettled = high.catch((error: unknown) => error);
      for (let i = 0; i < 200; i += 1) {
        if (readLeaseStoreStatus({ dbPath }).waiting.length === 1) break;
        await tick(10);
      }
      expect(readLeaseStoreStatus({ dbPath }).waiting).toHaveLength(1);
      const low = acquireLease(
        {
          semaphores: [semaphore],
          ...(lowMinimum !== undefined ? { minimum: lowMinimum } : {}),
          priority: 9,
          waitLimitMs: 250,
        },
        {
          dbPath,
          pollMs: 10,
          ...(lowMinimum !== undefined ? { resources: () => snapshots } : {}),
        },
      );
      await expect(low).rejects.toBeInstanceOf(LeaseWaitTimeoutError);
      expect(readLeaseStoreStatus({ dbPath }).waiting).toHaveLength(1);
      abort.abort();
      expect(await highSettled).toBeInstanceOf(LeaseAbortedError);
    }
  });
});
