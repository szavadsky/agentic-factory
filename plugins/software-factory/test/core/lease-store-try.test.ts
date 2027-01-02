import { describe, expect, it } from "bun:test";
import path from "node:path";
import {
  acquireLease,
  LeaseTierOrderError,
  readLeaseStoreStatus,
  tryAcquireLease,
} from "../../src/core/lease-store.js";
import type {
  LeaseOsProbes,
  LeaseRequest,
} from "../../src/core/lease-store-types.js";
import { waitFor } from "../helpers/lease-process.js";
import { makeTmp } from "../helpers/tmp.js";

function makeDbPath(prefix = "lease-try-"): string {
  return path.join(makeTmp(prefix), "leases.sqlite");
}

function probes(alive: Set<number>): LeaseOsProbes {
  return {
    isProcessAlive: (pid) => alive.has(pid),
    processStartTime: (pid) => `start-${pid}`,
    bootId: () => "boot-try",
    pidNamespace: () => "pid:[host]",
  };
}

function sem(
  name = "A",
  max = 1,
  tier = 0,
): LeaseRequest["semaphores"][number] {
  return { name, max, declaredIn: "test.yaml", tier };
}

describe("tryAcquireLease", () => {
  it("takes a free lease now and leaves no waiting row when refused", async () => {
    const dbPath = makeDbPath();
    const holder = await acquireLease(
      { semaphores: [sem()], waitLimitMs: 1000 },
      { dbPath },
    );
    try {
      const refused = await tryAcquireLease(
        { semaphores: [sem()], waitLimitMs: 1000 },
        { dbPath, writeLeaseFile: false, heartbeatTtlMs: false },
      );
      expect(refused).toBeUndefined();
      expect(readLeaseStoreStatus({ dbPath }).waiting).toEqual([]);
    } finally {
      await holder.release();
    }
    const taken = await tryAcquireLease(
      { semaphores: [sem()], waitLimitMs: 1000 },
      { dbPath, writeLeaseFile: false, heartbeatTtlMs: false },
    );
    expect(taken).toBeDefined();
    expect(readLeaseStoreStatus({ dbPath }).holds).toHaveLength(1);
    taken?.releaseSync();
    expect(readLeaseStoreStatus({ dbPath }).holds).toEqual([]);
  });

  it("serves a higher-priority waiter before a lower-priority take and the take before a lower waiter", async () => {
    const dbPath = makeDbPath();
    const alive = new Set([100, 200, 201, 300, 400]);
    const os = probes(alive);
    const holder = await acquireLease(
      { semaphores: [sem()], priority: 0, waitLimitMs: 1000 },
      { dbPath, os, pid: 100 },
    );
    const abortHigh = new AbortController();
    const abortLow = new AbortController();
    const high = acquireLease(
      { semaphores: [sem()], priority: 0, waitLimitMs: 5000 },
      { dbPath, os, pid: 200, pollMs: 10, signal: abortHigh.signal },
    );
    const low = acquireLease(
      { semaphores: [sem()], priority: 10, waitLimitMs: 5000 },
      { dbPath, os, pid: 201, pollMs: 10, signal: abortLow.signal },
    );
    const settled = Promise.allSettled([high, low]);
    try {
      await waitFor(
        () =>
          readLeaseStoreStatus({ dbPath, os }).waiting.length === 2
            ? true
            : undefined,
        "two waiters queued",
      );
      alive.delete(100);
      // The dead holder frees A; waiter priority 0 beats this priority-5 take.
      expect(
        await tryAcquireLease(
          { semaphores: [sem()], priority: 5, waitLimitMs: 1000 },
          {
            dbPath,
            os,
            pid: 300,
            writeLeaseFile: false,
            heartbeatTtlMs: false,
          },
        ),
      ).toBeUndefined();
      expect(readLeaseStoreStatus({ dbPath, os }).holds).toHaveLength(1);
    } finally {
      abortHigh.abort();
      abortLow.abort();
      const results = await settled;
      for (const result of results) {
        if (result.status === "fulfilled") {
          await result.value.release();
        }
      }
      await holder.release();
    }

    const dbPath2 = makeDbPath();
    const alive2 = new Set([100, 200, 201, 300]);
    const os2 = probes(alive2);
    const holder2 = await acquireLease(
      { semaphores: [sem()], priority: 0, waitLimitMs: 1000 },
      { dbPath: dbPath2, os: os2, pid: 100 },
    );
    const abortLow2 = new AbortController();
    const low2 = acquireLease(
      { semaphores: [sem()], priority: 10, waitLimitMs: 5000 },
      {
        dbPath: dbPath2,
        os: os2,
        pid: 201,
        pollMs: 10,
        signal: abortLow2.signal,
      },
    );
    const settled2 = low2.then(
      (lease) => ({ lease }),
      () => ({ lease: undefined }),
    );
    let granted: Awaited<typeof low2> | undefined;
    let grantedReleased = false;
    try {
      await waitFor(
        () =>
          readLeaseStoreStatus({ dbPath: dbPath2, os: os2 }).waiting.length ===
          1
            ? true
            : undefined,
        "low waiter queued",
      );
      alive2.delete(100);
      const taken = await tryAcquireLease(
        { semaphores: [sem()], priority: 5, waitLimitMs: 1000 },
        {
          dbPath: dbPath2,
          os: os2,
          pid: 300,
          writeLeaseFile: false,
          heartbeatTtlMs: false,
        },
      );
      expect(taken).toBeDefined();
      expect(
        readLeaseStoreStatus({ dbPath: dbPath2, os: os2 }).waiting,
      ).toHaveLength(1);
      taken?.releaseSync();
      const result = await settled2;
      granted = result.lease;
      expect(granted).toBeDefined();
      if (granted) {
        grantedReleased = true;
        await granted.release();
      }
    } finally {
      abortLow2.abort();
      const result = await settled2;
      if (result.lease && !grantedReleased) {
        await result.lease.release();
      }
      await holder2.release();
    }
  });

  it("honors nesting coverage and refuses an out-of-order nested request", async () => {
    const dbPath = makeDbPath();
    const outer = await acquireLease(
      { semaphores: [sem("A", 1, 0)], waitLimitMs: 1000 },
      { dbPath },
    );
    try {
      const covered = await tryAcquireLease(
        { semaphores: [sem("A", 1, 0)], waitLimitMs: 1000 },
        {
          dbPath,
          outerTokens: [outer.token],
          writeLeaseFile: false,
          heartbeatTtlMs: false,
        },
      );
      expect(covered?.nested).toBe(true);
      expect(covered?.semaphores).toEqual([]);
      covered?.releaseSync();

      await expect(
        tryAcquireLease(
          { semaphores: [sem("A", 1, 0), sem("B", 1, 0)], waitLimitMs: 1000 },
          {
            dbPath,
            outerTokens: [outer.token],
            writeLeaseFile: false,
            heartbeatTtlMs: false,
          },
        ),
      ).rejects.toBeInstanceOf(LeaseTierOrderError);
      expect(readLeaseStoreStatus({ dbPath }).waiting).toEqual([]);

      const inOrder = await tryAcquireLease(
        { semaphores: [sem("A", 1, 0), sem("B", 1, 5)], waitLimitMs: 1000 },
        {
          dbPath,
          outerTokens: [outer.token],
          writeLeaseFile: false,
          heartbeatTtlMs: false,
        },
      );
      expect(inOrder?.nested).toBe(true);
      expect(inOrder?.semaphores.map((entry) => entry.name)).toEqual(["B"]);
      inOrder?.releaseSync();
    } finally {
      await outer.release();
    }
  });

  it("does not pass a starved waiter's reservation", async () => {
    const dbPath = makeDbPath();
    const holder = await acquireLease(
      { semaphores: [sem()], waitLimitMs: 1000 },
      { dbPath },
    );
    const abort = new AbortController();
    const waiter = acquireLease(
      { semaphores: [sem()], priority: 0, waitLimitMs: 5000 },
      { dbPath, pollMs: 10, signal: abort.signal },
    );
    const settled = waiter.then(
      () => undefined,
      () => undefined,
    );
    try {
      await waitFor(
        () =>
          readLeaseStoreStatus({ dbPath }).waiting.length === 1
            ? true
            : undefined,
        "reservation waiter queued",
      );
      expect(
        await tryAcquireLease(
          { semaphores: [sem()], priority: 0, waitLimitMs: 1000 },
          {
            dbPath,
            skipLimit: 0,
            writeLeaseFile: false,
            heartbeatTtlMs: false,
          },
        ),
      ).toBeUndefined();
      expect(readLeaseStoreStatus({ dbPath }).waiting).toHaveLength(1);
    } finally {
      abort.abort();
      await settled;
      await holder.release();
    }
  });

  it("honors active backpressure and clears it when the source queue drains", async () => {
    const dbPath = makeDbPath();
    const gates = {
      name: "gates",
      max: 1,
      declaredIn: "test.yaml",
      backpressure: [{ target: "tasks", triggerAt: 1, releaseAt: 0, limit: 1 }],
    };
    const tasks = { name: "tasks", max: 4, declaredIn: "test.yaml" };
    const holder = await acquireLease(
      { semaphores: [gates], waitLimitMs: 1000 },
      { dbPath },
    );
    const abort = new AbortController();
    const waiter = acquireLease(
      { semaphores: [gates], waitLimitMs: 5000 },
      { dbPath, pollMs: 10, signal: abort.signal },
    );
    const settled = waiter.then(
      () => undefined,
      () => undefined,
    );
    const one = await acquireLease(
      { semaphores: [tasks], waitLimitMs: 1000 },
      { dbPath },
    );
    try {
      await waitFor(
        () =>
          readLeaseStoreStatus({ dbPath }).waiting.some((entry) =>
            entry.semaphores.some((entrySem) => entrySem.name === "gates"),
          )
            ? true
            : undefined,
        "source waiter queued for backpressure",
      );
      expect(
        await tryAcquireLease(
          { semaphores: [tasks], waitLimitMs: 1000 },
          { dbPath, writeLeaseFile: false, heartbeatTtlMs: false },
        ),
      ).toBeUndefined();
      abort.abort();
      await settled;
      await holder.release();
      const after = await tryAcquireLease(
        { semaphores: [tasks], waitLimitMs: 1000 },
        { dbPath, writeLeaseFile: false, heartbeatTtlMs: false },
      );
      expect(after).toBeDefined();
      after?.releaseSync();
    } finally {
      abort.abort();
      await settled;
      await holder.release();
      await one.release();
    }
  });

  it("keeps a bound command's lease while the original owner lives across the command exit gap", async () => {
    const dbPath = makeDbPath();
    const holder = await acquireLease(
      { semaphores: [sem()], waitLimitMs: 1000 },
      {
        dbPath,
        os: probes(new Set([100, 200])),
        pid: 100,
        heartbeatTtlMs: false,
      },
    );
    try {
      holder.bindCommand(200);
      const gapOs = probes(new Set([100, 300]));
      expect(
        await tryAcquireLease(
          { semaphores: [sem()], waitLimitMs: 0 },
          {
            dbPath,
            os: gapOs,
            pid: 300,
            heartbeatTtlMs: false,
          },
        ),
      ).toBeUndefined();
      expect(readLeaseStoreStatus({ dbPath, os: gapOs }).holds).toHaveLength(1);
    } finally {
      await holder.release();
    }
  });

  it("says no when its signal is already aborted", async () => {
    const dbPath = makeDbPath();
    const taken = await tryAcquireLease(
      { semaphores: [sem()], waitLimitMs: 1000 },
      {
        dbPath,
        signal: AbortSignal.abort(),
        writeLeaseFile: false,
        heartbeatTtlMs: false,
      },
    );
    expect(taken).toBeUndefined();
    expect(readLeaseStoreStatus({ dbPath }).holds).toEqual([]);
  });
});
