import { afterEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { removeTreeSync } from "../../src/core/fs-retry.js";
import {
  acquireLease,
  readLeaseStoreStatus,
} from "../../src/core/lease-store.js";
import type { LeaseSemaphoreConflict } from "../../src/core/lease-store-types.js";
import { waitForCondition } from "../helpers/process.js";

const tempDirs: string[] = [];

function makeDbPath(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lease-store-"));
  tempDirs.push(dir);
  return path.join(dir, "leases.sqlite");
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    removeTreeSync(dir);
  }
});

describe("lease store core semantics", () => {
  it("supports AsyncDisposable on normal exit and thrown error, with idempotent release", async () => {
    const dbPath = makeDbPath();
    let heldId: number | undefined;

    {
      await using lease = await acquireLease(
        {
          semaphores: [{ name: "a", max: 1, declaredIn: "local.yaml" }],
          priority: 0,
          waitLimitMs: 1_000,
        },
        { dbPath },
      );
      heldId = lease.id;
      expect(readLeaseStoreStatus({ dbPath }).holds).toHaveLength(1);
      await lease.release();
      await lease.release();
    }

    expect(heldId).toBeDefined();
    expect(readLeaseStoreStatus({ dbPath }).holds).toHaveLength(0);

    await expect(
      (async () => {
        await using _lease = await acquireLease(
          {
            semaphores: [{ name: "a", max: 1, declaredIn: "local.yaml" }],
            priority: 0,
            waitLimitMs: 1_000,
          },
          { dbPath },
        );
        expect(readLeaseStoreStatus({ dbPath }).holds).toHaveLength(1);
        throw new Error("boom");
      })(),
    ).rejects.toThrow("boom");

    expect(readLeaseStoreStatus({ dbPath }).holds).toHaveLength(0);
  });

  it("serves waiting requests by kernel priority then arrival order", async () => {
    const dbPath = makeDbPath();
    const order: string[] = [];

    const blocker = await acquireLease(
      {
        semaphores: [{ name: "gpu", max: 1, declaredIn: "local.yaml" }],
        priority: 0,
        waitLimitMs: 1_000,
      },
      { dbPath, pollMs: 10 },
    );

    const low = acquireLease(
      {
        semaphores: [{ name: "gpu", max: 1, declaredIn: "local.yaml" }],
        priority: 10,
        waitLimitMs: 2_000,
      },
      { dbPath, pollMs: 10 },
    ).then(async (lease) => {
      order.push("low");
      await lease.release();
    });
    await waitForCondition(
      () =>
        readLeaseStoreStatus({ dbPath }).waiting.some((w) => w.priority === 10),
      "low-priority waiter queued",
    );

    const highA = acquireLease(
      {
        semaphores: [{ name: "gpu", max: 1, declaredIn: "local.yaml" }],
        priority: 1,
        waitLimitMs: 2_000,
      },
      { dbPath, pollMs: 10 },
    ).then(async (lease) => {
      order.push("high-a");
      await lease.release();
    });
    await waitForCondition(
      () => readLeaseStoreStatus({ dbPath }).waiting.length === 2,
      "high-a waiter queued",
    );

    const highB = acquireLease(
      {
        semaphores: [{ name: "gpu", max: 1, declaredIn: "local.yaml" }],
        priority: 1,
        waitLimitMs: 2_000,
      },
      { dbPath, pollMs: 10 },
    ).then(async (lease) => {
      order.push("high-b");
      await lease.release();
    });
    await waitForCondition(
      () => readLeaseStoreStatus({ dbPath }).waiting.length === 3,
      "high-b waiter queued",
    );

    await blocker.release();
    await Promise.all([low, highA, highB]);

    expect(order).toEqual(["high-a", "high-b", "low"]);
  });

  it("prevents small requests from passing a large blocked request forever while letting disjoint work run", async () => {
    const dbPath = makeDbPath();
    const order: string[] = [];

    const holdA = await acquireLease(
      {
        semaphores: [{ name: "A", max: 1, declaredIn: "local.yaml" }],
        priority: 0,
        waitLimitMs: 1_000,
      },
      { dbPath, pollMs: 10, skipLimit: 2 },
    );

    const large = acquireLease(
      {
        semaphores: [
          { name: "A", max: 1, declaredIn: "local.yaml" },
          { name: "B", max: 1, declaredIn: "local.yaml" },
        ],
        priority: 5,
        waitLimitMs: 5_000,
      },
      { dbPath, pollMs: 10, skipLimit: 2 },
    ).then(async (lease) => {
      order.push("large");
      await lease.release();
    });
    await waitForCondition(
      () =>
        readLeaseStoreStatus({ dbPath }).waiting.some((w) =>
          w.semaphores.some((s) => s.name === "A"),
        ),
      "large waiter queued on A",
    );

    // First two small requests on B may pass (skipLimit = 2).
    const small1 = await acquireLease(
      {
        semaphores: [{ name: "B", max: 1, declaredIn: "local.yaml" }],
        priority: 5,
        waitLimitMs: 1_000,
      },
      { dbPath, pollMs: 10, skipLimit: 2 },
    );
    order.push("small-1");
    await small1.release();

    const small2 = await acquireLease(
      {
        semaphores: [{ name: "B", max: 1, declaredIn: "local.yaml" }],
        priority: 5,
        waitLimitMs: 1_000,
      },
      { dbPath, pollMs: 10, skipLimit: 2 },
    );
    order.push("small-2");
    await small2.release();

    // Third small request on B must wait behind the starved large request.
    let small3Granted = false;
    const small3 = acquireLease(
      {
        semaphores: [{ name: "B", max: 1, declaredIn: "local.yaml" }],
        priority: 1,
        waitLimitMs: 5_000,
      },
      { dbPath, pollMs: 10, skipLimit: 2 },
    ).then(async (lease) => {
      small3Granted = true;
      order.push("small-3");
      await lease.release();
    });

    // Disjoint semaphore C is unaffected and runs immediately.
    const disjoint = await acquireLease(
      {
        semaphores: [{ name: "C", max: 1, declaredIn: "local.yaml" }],
        priority: 9,
        waitLimitMs: 1_000,
      },
      { dbPath, pollMs: 10, skipLimit: 2 },
    );
    order.push("disjoint");
    await disjoint.release();

    await waitForCondition(
      () =>
        readLeaseStoreStatus({ dbPath }).waiting.some(
          (w) => w.priority === 1 && w.semaphores.some((s) => s.name === "B"),
        ),
      "small-3 waiter queued on B",
    );
    expect(small3Granted).toBe(false);

    await holdA.release();
    await Promise.all([large, small3]);

    expect(order).toEqual([
      "small-1",
      "small-2",
      "disjoint",
      "large",
      "small-3",
    ]);
  });

  it("reports a starved waiter blocked by held capacity without reservedByStarved", async () => {
    const dbPath = makeDbPath();
    const semaphores = [{ name: "x", max: 1, declaredIn: "local.yaml" }];
    const options = { dbPath, pollMs: 10, skipLimit: 1 };

    const holder = await acquireLease(
      { semaphores, priority: 0, waitLimitMs: 5_000 },
      options,
    );

    const starved = acquireLease(
      { semaphores, priority: 5, waitLimitMs: 5_000 },
      options,
    );
    await waitForCondition(() => {
      const waiting = readLeaseStoreStatus({ dbPath }).waiting;
      return waiting.length === 1 && waiting[0]?.priority === 5;
    }, "starved waiter queued");

    const skipper = acquireLease(
      { semaphores, priority: 0, waitLimitMs: 5_000 },
      options,
    );
    await waitForCondition(
      () => readLeaseStoreStatus({ dbPath }).waiting.length === 2,
      "skipper waiter queued",
    );
    await holder.release();
    const skipperLease = await skipper;
    await waitForCondition(() => {
      const waiting = readLeaseStoreStatus({ dbPath }).waiting;
      return waiting.length === 1 && waiting[0]?.priority === 5;
    }, "starved waiter remains queued after skipper acquires");

    let status = readLeaseStoreStatus({ dbPath });
    expect(status.waiting).toHaveLength(1);
    expect(status.waiting[0]?.waitingFor).toEqual([
      { kind: "semaphore", scope: "machine", name: "x", held: 1, limit: 1 },
    ]);

    const later = acquireLease(
      { semaphores, priority: 9, waitLimitMs: 5_000 },
      options,
    );
    await waitForCondition(() => {
      const waiting = readLeaseStoreStatus({ dbPath }).waiting;
      return waiting.length === 2 && waiting.some((w) => w.priority === 9);
    }, "later waiter queued");

    status = readLeaseStoreStatus({ dbPath });
    expect(status.waiting.find((w) => w.priority === 5)?.waitingFor).toEqual([
      { kind: "semaphore", scope: "machine", name: "x", held: 1, limit: 1 },
    ]);
    expect(status.waiting.find((w) => w.priority === 9)?.waitingFor).toEqual([
      {
        kind: "semaphore",
        scope: "machine",
        name: "x",
        held: 1,
        limit: 1,
        reservedByStarved: true,
      },
    ]);

    await skipperLease.release();
    const starvedLease = await starved;
    await starvedLease.release();
    const laterLease = await later;
    await laterLease.release();
  });
});

describe("lease store lower-maximum conflicts", () => {
  it("lets work already running above a lower maximum finish before granting the lower-max waiter", async () => {
    const dbPath = makeDbPath();
    const conflicts: LeaseSemaphoreConflict[][] = [];

    const first = await acquireLease(
      {
        semaphores: [{ name: "wide", max: 2, declaredIn: "/cfg/local-2.yaml" }],
        priority: 1,
        waitLimitMs: 1_000,
      },
      { dbPath, pollMs: 10 },
    );
    const second = await acquireLease(
      {
        semaphores: [{ name: "wide", max: 2, declaredIn: "/cfg/local-2.yaml" }],
        priority: 1,
        waitLimitMs: 1_000,
      },
      { dbPath, pollMs: 10 },
    );

    let lowerGranted = false;
    const lower = acquireLease(
      {
        semaphores: [{ name: "wide", max: 1, declaredIn: "/cfg/repo-1.yaml" }],
        priority: 1,
        waitLimitMs: 2_000,
      },
      {
        dbPath,
        pollMs: 10,
        onConflict: (c) => conflicts.push([...c]),
      },
    ).then((lease) => {
      lowerGranted = true;
      return lease;
    });

    await waitForCondition(() => {
      const status = readLeaseStoreStatus({ dbPath });
      return (
        status.holds.length === 2 &&
        status.waiting.length === 1 &&
        status.conflicts.length === 1
      );
    }, "lower-max waiter queued with conflict");
    let status = readLeaseStoreStatus({ dbPath });
    expect(status.holds).toHaveLength(2);
    expect(status.waiting).toHaveLength(1);
    expect(status.conflicts).toEqual([
      {
        scope: "machine",
        name: "wide",
        effectiveMax: 1,
        declarations: [
          { max: 1, declaredIn: "/cfg/repo-1.yaml" },
          { max: 2, declaredIn: "/cfg/local-2.yaml" },
        ],
      },
    ]);
    expect(conflicts[0]?.[0]?.declarations.map((d) => d.declaredIn)).toEqual([
      "/cfg/repo-1.yaml",
      "/cfg/local-2.yaml",
    ]);

    // A third max-2 requester also obeys effectiveMax = 1 and waits.
    let thirdGranted = false;
    const third = acquireLease(
      {
        semaphores: [{ name: "wide", max: 2, declaredIn: "/cfg/local-2.yaml" }],
        priority: 1,
        waitLimitMs: 2_000,
      },
      { dbPath, pollMs: 10 },
    ).then((lease) => {
      thirdGranted = true;
      return lease;
    });

    await first.release();
    await waitForCondition(() => {
      const status = readLeaseStoreStatus({ dbPath });
      return status.holds.length === 1 && status.waiting.length === 2;
    }, "one hold and two waiters after first release");
    expect(lowerGranted).toBe(false);
    expect(thirdGranted).toBe(false);

    await second.release();
    const lowerLease = await lower;
    expect(lowerGranted).toBe(true);
    await waitForCondition(() => {
      const status = readLeaseStoreStatus({ dbPath });
      return (
        status.holds.length === 1 &&
        status.holds[0]?.id === lowerLease.id &&
        status.waiting.length === 1
      );
    }, "lower-max lease holds while third waiter remains queued");
    expect(thirdGranted).toBe(false);

    status = readLeaseStoreStatus({ dbPath });
    expect(status.holds).toHaveLength(1);
    expect(status.holds[0]?.id).toBe(lowerLease.id);

    await lowerLease.release();
    const thirdLease = await third;
    await thirdLease.release();
    expect(readLeaseStoreStatus({ dbPath }).holds).toHaveLength(0);
  });
});
