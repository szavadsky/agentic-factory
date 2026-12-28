import { afterEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  acquireLease,
  readLeaseStoreStatus,
} from "../../src/core/lease-store.js";
import type { LeaseSemaphoreConflict } from "../../src/core/lease-store-types.js";
import {
  DEFAULT_LEASE_PRIORITY,
  LEASE_PRIORITY_ENV,
} from "../../src/core/lease-priority.js";
import {
  REPAIR_LEASE_PRIORITY,
  taskLeasePriority,
  TESTER_LEASE_PRIORITY,
} from "../../src/kernel/next.js";
import type { FlowDefinition } from "../../src/kernel/types.js";

const tempDirs: string[] = [];

function makeDbPath(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lease-store-"));
  tempDirs.push(dir);
  return path.join(dir, "leases.sqlite");
}

const tick = (ms = 20): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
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
    await tick(20);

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
    await tick(20);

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
    await tick(20);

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
    await tick(25);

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

    await tick(40);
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
    await tick(20);

    const skipper = acquireLease(
      { semaphores, priority: 0, waitLimitMs: 5_000 },
      options,
    );
    await tick(20);
    await holder.release();
    const skipperLease = await skipper;
    await tick(30);

    let status = readLeaseStoreStatus({ dbPath });
    expect(status.waiting).toHaveLength(1);
    expect(status.waiting[0]?.waitingFor).toEqual([
      { kind: "semaphore", scope: "machine", name: "x", held: 1, limit: 1 },
    ]);

    const later = acquireLease(
      { semaphores, priority: 9, waitLimitMs: 5_000 },
      options,
    );
    await tick(20);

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

    await tick(25);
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
    await tick(35);
    expect(lowerGranted).toBe(false);
    expect(thirdGranted).toBe(false);

    await second.release();
    const lowerLease = await lower;
    expect(lowerGranted).toBe(true);
    await tick(30);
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

describe("lease priority defaults and ordering", () => {
  it("defaults priority from FACTORY_LEASE_PRIORITY unless an explicit priority wins", async () => {
    const dbPath = makeDbPath();
    const semaphores = [
      { name: "env-priority", max: 1, declaredIn: "local.yaml" },
    ];
    const env = { [LEASE_PRIORITY_ENV]: "7" };
    const fromEnv = await acquireLease(
      { semaphores, waitLimitMs: 1_000 },
      { dbPath, pollMs: 10, env },
    );
    expect(
      readLeaseStoreStatus({ dbPath }).holds.find((h) => h.id === fromEnv.id)
        ?.priority,
    ).toBe(7);
    await fromEnv.release();
    const explicit = await acquireLease(
      { semaphores, priority: -3, waitLimitMs: 1_000 },
      { dbPath, pollMs: 10, env },
    );
    expect(
      readLeaseStoreStatus({ dbPath }).holds.find((h) => h.id === explicit.id)
        ?.priority,
    ).toBe(-3);
    await explicit.release();
  });

  it("grants higher dispatch ranks first among queued waiters", async () => {
    const dbPath = makeDbPath();
    const flows = {
      probe: {
        steps: [
          { id: "implement", prompt: "implementer", alias: "implementer" },
        ],
      },
    } as unknown as Record<string, FlowDefinition>;
    const planRank = taskLeasePriority(
      {
        type: "development",
        started: false,
        phase: "implement",
        flow: "probe",
        order: 1,
      },
      flows,
    );
    const startedRank = taskLeasePriority(
      {
        type: "development",
        started: true,
        phase: "implement",
        flow: "probe",
        order: 1,
      },
      flows,
    );
    const ranks = [
      TESTER_LEASE_PRIORITY, // positive tester last
      DEFAULT_LEASE_PRIORITY, // unranked default
      planRank,
      startedRank,
      REPAIR_LEASE_PRIORITY,
    ];
    const semaphores = [
      { name: "rank-queue", max: 1, declaredIn: "local.yaml" },
    ];
    const blocker = await acquireLease(
      { semaphores, priority: 0, waitLimitMs: 1_000 },
      { dbPath, pollMs: 10 },
    );
    const order: number[] = [];
    const waiters = ranks.map((priority, index) =>
      acquireLease(
        { semaphores, priority, waitLimitMs: 5_000 },
        { dbPath, pollMs: 10, skipLimit: 100 },
      ).then(async (lease) => {
        order.push(index);
        await lease.release();
      }),
    );
    await tick(50);
    await blocker.release();
    await Promise.all(waiters);
    expect(order).toEqual([4, 3, 2, 1, 0]);
  });
});
