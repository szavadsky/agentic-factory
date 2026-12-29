import { describe, expect, it } from "bun:test";
import path from "node:path";
import {
  DEFAULT_LEASE_PRIORITY,
  LEASE_PRIORITY_ENV,
} from "../../src/core/lease-priority.js";
import {
  acquireLease,
  readLeaseStoreStatus,
} from "../../src/core/lease-store.js";
import {
  REPAIR_LEASE_PRIORITY,
  taskLeasePriority,
  TESTER_LEASE_PRIORITY,
} from "../../src/kernel/next.js";
import type { FlowDefinition } from "../../src/kernel/types.js";
import { waitForCondition } from "../helpers/process.js";
import { makeTmp } from "../helpers/tmp.js";

function makeDbPath(): string {
  return path.join(makeTmp("lease-priority-"), "leases.sqlite");
}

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
    await waitForCondition(
      () => readLeaseStoreStatus({ dbPath }).waiting.length === ranks.length,
      "every ranked waiter queued",
    );
    await blocker.release();
    await Promise.all(waiters);
    expect(order).toEqual([4, 3, 2, 1, 0]);
  });

  it("lets one overtaken gate, not the whole backlog, go ahead of later repairs", async () => {
    const dbPath = makeDbPath();
    const semaphores = [{ name: "gate", max: 1, declaredIn: "local.yaml" }];
    const holder = await acquireLease(
      { semaphores, priority: 0, waitLimitMs: 1_000 },
      { dbPath },
    );
    const order: string[] = [];
    const waiters: Promise<void>[] = [];
    const queue = async (name: string, priority: number) => {
      waiters.push(
        acquireLease(
          { semaphores, priority, waitLimitMs: 60_000 },
          { dbPath, pollMs: 10 },
        ).then(async (lease) => {
          order.push(name);
          await lease.release();
        }),
      );
      await waitForCondition(
        () =>
          readLeaseStoreStatus({ dbPath }).waiting.length === waiters.length,
        `${name} queued`,
      );
    };
    for (const name of ["gate1", "gate2", "gate3"]) await queue(name, 9);
    for (const name of ["repair1", "repair2", "repair3"]) await queue(name, 1);
    await holder.release();
    await Promise.all(waiters);
    expect(order).toEqual([
      "repair1",
      "repair2",
      "gate1",
      "repair3",
      "gate2",
      "gate3",
    ]);
  });

  it("moves the skip credit on once the oldest waiter is starved on another semaphore", async () => {
    const dbPath = makeDbPath();
    const resources = () => ({
      totalCores: 8,
      totalMemoryMb: 16_384,
      freeMemoryMb: 16_384,
    });
    const request = (name: string, priority: number) => ({
      semaphores: [{ name, max: 1, declaredIn: "local.yaml" }],
      minimum: { memoryMb: 1 },
      priority,
      waitLimitMs: 60_000,
    });
    const heldOther = await acquireLease(request("other", 0), {
      dbPath,
      resources,
    });
    const holder = await acquireLease(request("gate", 0), {
      dbPath,
      resources,
    });
    const order: string[] = [];
    const waiters: Promise<void>[] = [];
    const queue = async (name: string, semaphore: string, priority: number) => {
      waiters.push(
        acquireLease(request(semaphore, priority), {
          dbPath,
          resources,
          pollMs: 10,
        }).then(async (lease) => {
          order.push(name);
          await lease.release();
        }),
      );
      await waitForCondition(
        () =>
          readLeaseStoreStatus({ dbPath }).waiting.length === waiters.length,
        `${name} queued`,
      );
    };
    await queue("stuck", "other", 5);
    await queue("late", "gate", 5);
    for (let i = 1; i <= 5; i += 1) await queue(`repair${i}`, "gate", 1);
    await holder.release();
    await waitForCondition(() => order.length === 6, "gate queue drained");
    await heldOther.release();
    await Promise.all(waiters);
    expect(order).toEqual([
      "repair1",
      "repair2",
      "repair3",
      "repair4",
      "late",
      "repair5",
      "stuck",
    ]);
  });
});
