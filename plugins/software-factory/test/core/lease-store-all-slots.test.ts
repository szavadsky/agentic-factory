import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { removeTreeSync } from "../../src/core/fs-retry.js";
import {
  acquireLease,
  LeaseAbortedError,
  LeaseWaitTimeoutError,
  readLeaseStoreStatus,
} from "../../src/core/lease-store.js";
import type { LeaseOsProbes } from "../../src/core/lease-store-types.js";
import { semaphoreLimits } from "../../src/kernel/semaphores.js";
import { runDeclaredGate } from "../../src/kernel/gates.js";
import { waitFor, withLeaseDb } from "../helpers/lease-process.js";

const tempDirs: string[] = [];

function makeDbPath(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lease-all-slots-"));
  tempDirs.push(dir);
  return path.join(dir, "leases.sqlite");
}

function fakeOs(pids: Record<number, number>): LeaseOsProbes {
  return {
    isProcessAlive: (pid) => pid in pids,
    processStartTime: (pid) => (pid in pids ? `start-${pid}` : undefined),
    bootId: () => "boot-1",
    processes: () =>
      Object.entries(pids).map(([pid, ppid]) => ({
        pid: Number(pid),
        ppid,
        pgid: Number(pid),
        command: `proc-${pid}`,
      })),
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    removeTreeSync(dir);
  }
});

describe("allSlots machine-wide leases", () => {
  it("waits until every holder releases and blocks later peers while draining and held", async () => {
    const dbPath = makeDbPath();
    const peer = await acquireLease(
      {
        semaphores: [{ name: "tests-gate", max: 2, declaredIn: "repo.yaml" }],
        priority: 0,
        waitLimitMs: 1_000,
      },
      { dbPath, pollMs: 10 },
    );

    const events: string[] = [];
    const aloneWait = acquireLease(
      {
        semaphores: [
          {
            name: "tests-gate",
            max: 2,
            declaredIn: "repo.yaml",
            allSlots: true,
          },
        ],
        priority: 0,
        waitLimitMs: 2_000,
      },
      { dbPath, pollMs: 10 },
    ).then((lease) => {
      events.push("alone-granted");
      return lease;
    });

    await waitFor(
      () =>
        readLeaseStoreStatus({ dbPath }).waiting.length === 1
          ? true
          : undefined,
      "allSlots lease queued",
    );

    // Later single-slot waiter must queue behind the draining allSlots waiter
    // even though peer only occupies 1 of 2 slots.
    const lateWait = acquireLease(
      {
        semaphores: [{ name: "tests-gate", max: 2, declaredIn: "repo.yaml" }],
        priority: 0,
        waitLimitMs: 2_000,
      },
      { dbPath, pollMs: 10 },
    ).then((lease) => {
      events.push("late-granted");
      return lease;
    });

    await waitFor(
      () =>
        readLeaseStoreStatus({ dbPath }).waiting.length === 2
          ? true
          : undefined,
      "late waiter queued behind draining allSlots",
    );
    const lateEntry = readLeaseStoreStatus({ dbPath }).waiting.find(
      (entry) => !entry.semaphores[0]?.allSlots,
    );
    expect(lateEntry?.waitingFor?.[0]).toEqual({
      kind: "semaphore",
      scope: "machine",
      name: "tests-gate",
      held: 1,
      limit: 2,
    });
    expect(events).toEqual([]);

    await peer.release();
    const alone = await aloneWait;
    expect(events).toEqual(["alone-granted"]);
    const heldStatus = readLeaseStoreStatus({ dbPath });
    expect(heldStatus.holds).toHaveLength(1);
    expect(heldStatus.holds[0]?.semaphores[0]?.allSlots).toBe(true);
    expect(heldStatus.waiting).toHaveLength(1);
    expect(heldStatus.waiting[0]?.waitingFor?.[0]).toMatchObject({
      kind: "semaphore",
      name: "tests-gate",
      held: 2,
      limit: 2,
    });

    await alone.release();
    const late = await lateWait;
    expect(events).toEqual(["alone-granted", "late-granted"]);
    await late.release();
    expect(readLeaseStoreStatus({ dbPath }).holds).toHaveLength(0);
  });

  it("blocks a peer declaring a higher conflicting max while allSlots is held", async () => {
    const dbPath = makeDbPath();
    await using alone = await acquireLease(
      {
        semaphores: [
          {
            name: "tests-gate",
            max: 2,
            declaredIn: "a.yaml",
            allSlots: true,
          },
        ],
        priority: 0,
        waitLimitMs: 1_000,
      },
      { dbPath, pollMs: 10 },
    );
    expect(alone.id).toBeGreaterThan(0);

    await expect(
      acquireLease(
        {
          semaphores: [{ name: "tests-gate", max: 4, declaredIn: "b.yaml" }],
          priority: 0,
          waitLimitMs: 80,
        },
        { dbPath, pollMs: 10 },
      ),
    ).rejects.toBeInstanceOf(LeaseWaitTimeoutError);
  });

  it("honors nested coverage for allSlots when outer holds all slots or max is 1", async () => {
    const dbPath = makeDbPath();
    const osProbes = fakeOs({ 100: 1, 200: 100 });

    // Outer holds all slots with max=2: covers nested allSlots and normal.
    await using outerAll = await acquireLease(
      {
        semaphores: [
          {
            name: "s-all",
            max: 2,
            declaredIn: "a.yaml",
            allSlots: true,
          },
        ],
        priority: 0,
        waitLimitMs: 1_000,
      },
      { dbPath, os: osProbes, pid: 100 },
    );
    await using nestedAll = await acquireLease(
      {
        semaphores: [
          {
            name: "s-all",
            max: 2,
            declaredIn: "a.yaml",
            allSlots: true,
          },
        ],
        priority: 0,
        waitLimitMs: 200,
      },
      { dbPath, os: osProbes, pid: 200, env: outerAll.env() },
    );
    expect(nestedAll.nested).toBe(true);
    expect(nestedAll.coveredSemaphores).toEqual([
      { scope: "machine", name: "s-all" },
    ]);

    // Outer holds 1 slot with max=1: covers nested allSlots (effectiveMax pinned to 1).
    await using outerSingle = await acquireLease(
      {
        semaphores: [{ name: "s-one", max: 1, declaredIn: "a.yaml" }],
        priority: 0,
        waitLimitMs: 1_000,
      },
      { dbPath, os: osProbes, pid: 100 },
    );
    await using nestedOne = await acquireLease(
      {
        semaphores: [
          {
            name: "s-one",
            max: 1,
            declaredIn: "a.yaml",
            allSlots: true,
          },
        ],
        priority: 0,
        waitLimitMs: 200,
      },
      { dbPath, os: osProbes, pid: 200, env: outerSingle.env() },
    );
    expect(nestedOne.nested).toBe(true);
    expect(nestedOne.coveredSemaphores).toEqual([
      { scope: "machine", name: "s-one" },
    ]);
  });
});

describe("nested allSlots and gate-alone coverage", () => {
  it("covers nested allSlots under a partial outer hold without upgrading it", async () => {
    const dbPath = makeDbPath();
    const osProbes = fakeOs({ 100: 1, 200: 100, 300: 100 });
    const status = () => readLeaseStoreStatus({ dbPath, os: osProbes });
    const request = (allSlots: boolean, waitLimitMs: number) => ({
      semaphores: [
        { name: "s-partial", max: 3, declaredIn: "a.yaml", allSlots },
      ],
      priority: 0,
      waitLimitMs,
    });
    await using outer = await acquireLease(request(false, 1_000), {
      dbPath,
      os: osProbes,
      pid: 100,
    });
    // A queued exclusive request must not stall the covered one: it waits for
    // the outer lease, which waits for its child.
    const abort = new AbortController();
    const queued = acquireLease(request(true, 60_000), {
      dbPath,
      os: osProbes,
      pid: 300,
      signal: abort.signal,
      pollMs: 10,
    }).catch((error: unknown) => error);
    await waitFor(
      () => (status().waiting.length === 1 ? true : undefined),
      "exclusive peer queued behind the outer hold",
    );

    await using nested = await acquireLease(request(true, 0), {
      dbPath,
      os: osProbes,
      pid: 200,
      env: outer.env(),
    });
    expect(nested.coveredSemaphores).toEqual([
      { scope: "machine", name: "s-partial" },
    ]);
    expect(nested.semaphores).toEqual([]);
    expect(status().holds).toHaveLength(1);
    abort.abort();
    expect(await queued).toBeInstanceOf(LeaseAbortedError);
  });

  it("runs a host-faulted gate again under a partial outer lease instead of self-waiting", async () => {
    const dbPath = makeDbPath();
    const dir = path.dirname(dbPath);
    const file = (name: string) => path.join(dir, name);
    const outer = await acquireLease(
      {
        semaphores: [{ name: "tests-gate", max: 2, declaredIn: "a.yaml" }],
        priority: 0,
        waitLimitMs: 1_000,
      },
      { dbPath },
    );
    const savedToken = process.env.FACTORY_LEASE_TOKEN;
    process.env.FACTORY_LEASE_TOKEN = outer.token;
    try {
      await withLeaseDb(dbPath, async () => {
        const gate = runDeclaredGate(
          dir,
          {
            id: "probe",
            semaphores: ["tests-gate"],
            command: `echo x >> runs; if [ $(wc -l < runs) -eq 1 ]; then exit 127; else echo entered > alone; while [ ! -f go ]; do sleep 0.05; done; fi`,
          },
          semaphoreLimits([{ name: "tests-gate", max: 2 }]),
          undefined,
          undefined,
          undefined,
          300,
        );
        try {
          await waitFor(
            () => (fs.existsSync(file("alone")) ? true : undefined),
            "host-faulted gate entered alone",
          );
          // The outer lease covers the gate: no second row, no exclusivity.
          expect(readLeaseStoreStatus({ dbPath }).holds).toHaveLength(1);

          fs.writeFileSync(file("go"), "go");
          const { check } = await gate;
          expect(check.ok).toBe(true);
          expect(
            fs.readFileSync(file("runs"), "utf8").trim().split("\n"),
          ).toHaveLength(2);
        } finally {
          fs.writeFileSync(file("go"), "go");
          await gate.catch(() => undefined);
        }
      });
    } finally {
      if (savedToken === undefined) {
        delete process.env.FACTORY_LEASE_TOKEN;
      } else {
        process.env.FACTORY_LEASE_TOKEN = savedToken;
      }
      await outer.release();
    }
    expect(readLeaseStoreStatus({ dbPath }).holds).toHaveLength(0);
  });

  it("reads and migrates legacy lease_semaphores tables without all_slots", async () => {
    const dbPath = makeDbPath();
    const db = new Database(dbPath, { create: true });
    db.exec(`
      CREATE TABLE leases (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        token TEXT,
        pid_ns TEXT,
        inheritable INTEGER NOT NULL DEFAULT 0,
        owner_pid INTEGER NOT NULL,
        owner_start_time TEXT,
        owner_boot_id TEXT,
        priority INTEGER NOT NULL,
        enqueued_at INTEGER NOT NULL,
        granted_at INTEGER,
        state TEXT NOT NULL CHECK (state IN ('waiting', 'held')),
        wait_limit_ms INTEGER NOT NULL,
        min_cores REAL,
        min_memory_mb REAL,
        min_cpu_percent REAL,
        skip_count INTEGER NOT NULL DEFAULT 0,
        waiting_for TEXT
      );
      CREATE TABLE lease_semaphores (
        lease_id INTEGER NOT NULL REFERENCES leases(id) ON DELETE CASCADE,
        scope TEXT NOT NULL,
        name TEXT NOT NULL,
        max INTEGER NOT NULL CHECK (max >= 1),
        declared_in TEXT NOT NULL,
        PRIMARY KEY (lease_id, scope, name)
      );
    `);
    db.close();

    expect(readLeaseStoreStatus({ dbPath }).holds).toEqual([]);

    await using lease = await acquireLease(
      {
        semaphores: [
          {
            name: "migrated",
            max: 2,
            declaredIn: "a.yaml",
            allSlots: true,
          },
        ],
        priority: 0,
        waitLimitMs: 1_000,
      },
      { dbPath },
    );
    expect(lease.id).toBeGreaterThan(0);
    expect(
      readLeaseStoreStatus({ dbPath }).holds[0]?.semaphores[0]?.allSlots,
    ).toBe(true);
  });
});
