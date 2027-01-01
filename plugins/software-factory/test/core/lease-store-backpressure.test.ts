import { afterEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { removeTreeSync } from "../../src/core/fs-retry.js";
import {
  acquireLease,
  LeaseAbortedError,
  readLeaseStoreStatus,
} from "../../src/core/lease-store.js";
import type { Lease, LeaseRequest } from "../../src/core/lease-store-types.js";
import { readLine, spawnBun, waitFor } from "../helpers/lease-process.js";

const STORE_MODULE = path.resolve(
  import.meta.dir,
  "../../src/core/lease-store.ts",
);

const tempDirs: string[] = [];
const spawned: ReturnType<typeof Bun.spawn>[] = [];

function makeTempDir(prefix = "lease-bp-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function stopChild(child: ReturnType<typeof Bun.spawn>): Promise<number> {
  (child.stdin as Bun.FileSink).write("go\n");
  (child.stdin as Bun.FileSink).end();
  return child.exited;
}

function workerScript(input: {
  dbPath: string;
  label: string;
  priority: number;
  semaphores: string;
}): string {
  return `
    import { acquireLease } from ${JSON.stringify(STORE_MODULE)};
    const lease = await acquireLease(
      {
        semaphores: ${input.semaphores},
        priority: ${input.priority},
        waitLimitMs: 20000,
      },
      { dbPath: ${JSON.stringify(input.dbPath)}, pollMs: 10 },
    );
    console.log("HELD:" + ${JSON.stringify(input.label)});
    await new Promise((resolve) => {
      process.stdin.once("data", () => {
        process.stdin.pause();
        resolve();
      });
      process.stdin.resume();
    });
    await lease.release();
  `;
}

function countWaiting(dbPath: string, semaphore: string): number {
  return readLeaseStoreStatus({ dbPath }).waiting.filter((entry) =>
    entry.semaphores.some((sem) => sem.name === semaphore),
  ).length;
}

function countHeld(dbPath: string, semaphore: string): number {
  return readLeaseStoreStatus({ dbPath }).holds.filter((entry) =>
    entry.semaphores.some((sem) => sem.name === semaphore),
  ).length;
}

const GATES_DECL = JSON.stringify([
  {
    name: "gates",
    max: 1,
    declaredIn: "config.yaml",
    backpressure: [{ target: "tasks", triggerAt: 3, releaseAt: 1 }],
  },
]);

const TASKS_DECL = JSON.stringify([
  { name: "tasks", max: 4, declaredIn: "config.yaml" },
]);

afterEach(async () => {
  while (spawned.length > 0) {
    const child = spawned.pop()!;
    if (child.exitCode === null) {
      child.kill("SIGKILL");
      await child.exited;
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    removeTreeSync(dir, 60);
  }
});

async function coGrantedWaiterLeasesStayUncounted() {
  const dbPath = path.join(makeTempDir(), "leases.sqlite");
  const alive = new Set([2101, 2102, 2103, 2104, 2105, 2106, 2107]);
  const starts = new Map([...alive].map((pid) => [pid, `start-${pid}`]));
  const os = {
    isProcessAlive: (pid: number) => alive.has(pid),
    processStartTime: (pid: number) => starts.get(pid),
    bootId: () => "boot-bp",
  };
  const acquire = (pid: number, request: LeaseRequest, signal?: AbortSignal) =>
    acquireLease(request, { dbPath, os, pid, pollMs: 10, signal });
  const gatesDecl: LeaseRequest["semaphores"][number] = {
    name: "gates",
    max: 2,
    declaredIn: "config.yaml",
    backpressure: [{ target: "tasks", triggerAt: 2, releaseAt: 0, limit: 1 }],
  };
  const gatesRequest: LeaseRequest = {
    semaphores: [gatesDecl],
    priority: 0,
    waitLimitMs: 5_000,
  };
  const tasksRequest: LeaseRequest = {
    semaphores: [{ name: "tasks", max: 4, declaredIn: "config.yaml" }],
    priority: 0,
    waitLimitMs: 200,
  };

  const liveBlocker = await acquire(2102, {
    semaphores: [{ name: "blockerLive", max: 1, declaredIn: "config.yaml" }],
    priority: 0,
    waitLimitMs: 1_000,
  });
  await acquire(2101, {
    semaphores: [{ name: "blockerDead", max: 1, declaredIn: "config.yaml" }],
    priority: 0,
    waitLimitMs: 1_000,
  });
  const abortQueued = new AbortController();
  const queuedLive = acquire(
    2104,
    {
      semaphores: [
        gatesDecl,
        { name: "blockerLive", max: 1, declaredIn: "config.yaml" },
      ],
      priority: 0,
      waitLimitMs: 5_000,
    },
    abortQueued.signal,
  ).then(
    (lease) => ({ lease }),
    (error: unknown) => ({ error }),
  );
  const coGrantedPromise = acquire(2103, {
    semaphores: [{ name: "blockerDead", max: 1, declaredIn: "config.yaml" }],
    priority: 0,
    waitLimitMs: 5_000,
  });

  alive.delete(2101);
  const gateLease = await acquire(2105, gatesRequest);
  const coGranted = await coGrantedPromise;
  let firstTask: Lease | undefined;
  let secondTask: Lease | undefined;
  try {
    firstTask = await acquire(2106, tasksRequest);
    secondTask = await acquire(2107, tasksRequest);
  } finally {
    await secondTask?.release();
    await firstTask?.release();
    await gateLease.release();
    await coGranted.release();
    abortQueued.abort();
    const queued = await queuedLive;
    await liveBlocker.release();
    if ("lease" in queued) {
      await queued.lease.release();
    }
    expect("error" in queued ? queued.error : undefined).toBeInstanceOf(
      LeaseAbortedError,
    );
  }
}

describe("lease store backpressure across processes", () => {
  it("slows new starts across processes at the trigger and lower release level", async () => {
    const dbPath = path.join(makeTempDir(), "leases.sqlite");
    const running = await acquireLease(
      {
        semaphores: [{ name: "tasks", max: 4, declaredIn: "config.yaml" }],
        priority: 0,
        waitLimitMs: 2_000,
      },
      { dbPath, pollMs: 10 },
    );

    const holder = spawnBun(
      workerScript({
        dbPath,
        label: "holder",
        priority: 0,
        semaphores: GATES_DECL,
      }),
      spawned,
    );
    await readLine(holder.stdout as ReadableStream<Uint8Array>, "HELD:holder");

    const gates = [1, 2, 3].map((priority) =>
      spawnBun(
        workerScript({
          dbPath,
          label: `gate-${priority}`,
          priority,
          semaphores: GATES_DECL,
        }),
        spawned,
      ),
    );
    await waitFor(
      () => (countWaiting(dbPath, "gates") === 3 ? true : undefined),
      "three queued gates",
    );

    const first = spawnBun(
      workerScript({
        dbPath,
        label: "task-1",
        priority: 5,
        semaphores: TASKS_DECL,
      }),
      spawned,
    );
    await waitFor(
      () => (countWaiting(dbPath, "tasks") === 1 ? true : undefined),
      "first task slowed by queued gates",
    );
    expect(countHeld(dbPath, "tasks")).toBe(1);
    expect(
      readLeaseStoreStatus({ dbPath }).holds.some((h) => h.id === running.id),
    ).toBe(true);

    await running.release();
    await readLine(first.stdout as ReadableStream<Uint8Array>, "HELD:task-1");

    const second = spawnBun(
      workerScript({
        dbPath,
        label: "task-2",
        priority: 6,
        semaphores: TASKS_DECL,
      }),
      spawned,
    );
    await waitFor(
      () => (countWaiting(dbPath, "tasks") === 1 ? true : undefined),
      "second task queued behind the one-start cap",
    );

    await stopChild(holder);
    await readLine(
      gates[0]!.stdout as ReadableStream<Uint8Array>,
      "HELD:gate-1",
    );
    // Queued gates dropped 3 -> 2, still above releaseAt 1: pressure stays on.
    expect(countWaiting(dbPath, "tasks")).toBe(1);
    expect(countHeld(dbPath, "tasks")).toBe(1);

    await stopChild(gates[0]!);
    await readLine(
      gates[1]!.stdout as ReadableStream<Uint8Array>,
      "HELD:gate-2",
    );
    // Queued gates dropped 2 -> 1, hitting releaseAt: pressure clears.
    await readLine(second.stdout as ReadableStream<Uint8Array>, "HELD:task-2");
    expect(countHeld(dbPath, "tasks")).toBe(2);

    await Promise.all([stopChild(first), stopChild(second)]);
    await stopChild(gates[1]!);
    await readLine(
      gates[2]!.stdout as ReadableStream<Uint8Array>,
      "HELD:gate-3",
    );
    await stopChild(gates[2]!);
    await waitFor(() => {
      const status = readLeaseStoreStatus({ dbPath });
      return status.holds.length === 0 && status.waiting.length === 0
        ? true
        : undefined;
    }, "all leases released");
  });

  it("clears pressure when the last queued source waiter aborts", async () => {
    const dbPath = path.join(makeTempDir(), "leases.sqlite");
    const gatesRequest: LeaseRequest = {
      semaphores: [
        {
          name: "gates",
          max: 1,
          declaredIn: "config.yaml",
          backpressure: [{ target: "tasks", triggerAt: 1, releaseAt: 0 }],
        },
      ],
      priority: 0,
      waitLimitMs: 5_000,
    };
    const tasksRequest: LeaseRequest = {
      semaphores: [{ name: "tasks", max: 2, declaredIn: "config.yaml" }],
      priority: 0,
      waitLimitMs: 5_000,
    };
    const holder = await acquireLease(gatesRequest, { dbPath, pollMs: 10 });
    const running = await acquireLease(tasksRequest, { dbPath, pollMs: 10 });
    const abort = new AbortController();
    const abortedGate = acquireLease(gatesRequest, {
      dbPath,
      signal: abort.signal,
      pollMs: 10,
    });
    await waitFor(
      () => (countWaiting(dbPath, "gates") === 1 ? true : undefined),
      "queued gate",
    );

    let taskGranted = false;
    const waitingTask = acquireLease(tasksRequest, { dbPath, pollMs: 10 }).then(
      (lease) => {
        taskGranted = true;
        return lease;
      },
    );
    await waitFor(
      () => (countWaiting(dbPath, "tasks") === 1 ? true : undefined),
      "task waiting under pressure",
    );
    expect(taskGranted).toBe(false);

    abort.abort();
    await expect(abortedGate).rejects.toBeInstanceOf(LeaseAbortedError);
    const taskLease = await waitingTask;
    expect(taskGranted).toBe(true);

    await taskLease.release();
    await running.release();
    await holder.release();
  });

  it("does not trigger pressure for a request granted before it ever queues", async () => {
    const dbPath = path.join(makeTempDir(), "leases.sqlite");
    const gatesDecl: LeaseRequest["semaphores"][number] = {
      name: "gates",
      max: 2,
      declaredIn: "config.yaml",
      backpressure: [{ target: "tasks", triggerAt: 2, releaseAt: 0, limit: 1 }],
    };
    const gatesRequest: LeaseRequest = {
      semaphores: [gatesDecl],
      priority: 0,
      waitLimitMs: 5_000,
    };
    const blockerRequest: LeaseRequest = {
      semaphores: [{ name: "blocker", max: 1, declaredIn: "config.yaml" }],
      priority: 0,
      waitLimitMs: 5_000,
    };
    const tasksRequest: LeaseRequest = {
      semaphores: [{ name: "tasks", max: 4, declaredIn: "config.yaml" }],
      priority: 0,
      waitLimitMs: 5_000,
    };

    const blockerHolder = await acquireLease(blockerRequest, {
      dbPath,
      pollMs: 10,
    });
    const gateHolder = await acquireLease(gatesRequest, {
      dbPath,
      pollMs: 10,
    });
    const running = await acquireLease(tasksRequest, { dbPath, pollMs: 10 });

    const abort = new AbortController();
    const blockedGate = acquireLease(
      {
        semaphores: [gatesDecl, ...blockerRequest.semaphores],
        priority: 0,
        waitLimitMs: 5_000,
      },
      { dbPath, signal: abort.signal, pollMs: 10 },
    );
    await waitFor(
      () => (countWaiting(dbPath, "gates") === 1 ? true : undefined),
      "gate blocked on blocker",
    );

    // Fits the remaining gates slot, so it is granted without ever queueing.
    const secondGate = await acquireLease(gatesRequest, {
      dbPath,
      pollMs: 10,
    });
    expect(countHeld(dbPath, "gates")).toBe(2);
    expect(countWaiting(dbPath, "gates")).toBe(1);

    // Still below triggerAt 2, so tasks remain unthrottled.
    const secondTask = await acquireLease(tasksRequest, {
      dbPath,
      pollMs: 10,
    });
    expect(countHeld(dbPath, "tasks")).toBe(2);

    abort.abort();
    await expect(blockedGate).rejects.toBeInstanceOf(LeaseAbortedError);

    await secondTask.release();
    await running.release();
    await secondGate.release();
    await gateHolder.release();
    await blockerHolder.release();
  });

  it(
    "keeps an immediate lease out of queued counts when a co-granted waiter is promoted",
    coGrantedWaiterLeasesStayUncounted,
  );

  it("validates backpressure rules at the request boundary", async () => {
    const dbPath = path.join(makeTempDir(), "leases.sqlite");
    const request = (
      backpressure: LeaseRequest["semaphores"][number]["backpressure"],
    ): LeaseRequest => ({
      semaphores: [
        {
          name: "gates",
          max: 1,
          declaredIn: "config.yaml",
          backpressure,
        },
      ],
      priority: 0,
      waitLimitMs: 100,
    });

    await expect(
      acquireLease(request([{ target: "gates", triggerAt: 1, releaseAt: 0 }]), {
        dbPath,
      }),
    ).rejects.toThrow("cannot apply backpressure to itself");
    await expect(
      acquireLease(request([{ target: "tasks", triggerAt: 1, releaseAt: 1 }]), {
        dbPath,
      }),
    ).rejects.toThrow("strictly lower");
    await expect(
      acquireLease(
        request([{ target: "tasks", triggerAt: 1, releaseAt: 0, limit: 0 }]),
        { dbPath },
      ),
    ).rejects.toThrow("positive integer");
    await expect(
      acquireLease(
        request([
          { target: "tasks", triggerAt: 1, releaseAt: 0 },
          { target: "tasks", triggerAt: 2, releaseAt: 0 },
        ]),
        { dbPath },
      ),
    ).rejects.toThrow("twice");
  });
});
