import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import { spawn } from "node:child_process";
import path from "node:path";
import {
  acquireLease,
  LeaseLostError,
  LeaseWaitTimeoutError,
  readLeaseStoreStatus,
  releaseLeaseById,
} from "../../src/core/lease-store.js";
import type { LeaseOsProbes } from "../../src/core/lease-store-types.js";
import { hostOs } from "../../src/core/os/index.js";
import { makeTmp } from "../helpers/tmp.js";

const STORE_MODULE = path.resolve(
  import.meta.dir,
  "../../src/core/lease-store.ts",
);

function fixedProbes(alivePids: readonly number[]): LeaseOsProbes {
  const alive = new Set(alivePids);
  return {
    isProcessAlive: (pid) => alive.has(pid),
    processStartTime: (pid) => (alive.has(pid) ? `start-${pid}` : undefined),
    bootId: () => "boot-1",
    pidNamespace: () => "pid:[host]",
    processes: () => [
      { pid: 3000, ppid: 2000, pgid: 2000 },
      { pid: 2000, ppid: 1000, pgid: 1000 },
      { pid: 1000, ppid: 1, pgid: 1 },
    ],
  };
}

function gateRequest(name = "tests-gate", max = 2) {
  return {
    semaphores: [{ name, max, declaredIn: "repo.yaml", scope: "machine" }],
    priority: 0,
    waitLimitMs: 5_000,
  };
}

function readHeldExpiresAt(dbPath: string): number {
  const db = new Database(dbPath, { readonly: true });
  try {
    db.exec("PRAGMA busy_timeout = 5000;");
    const row = db
      .query("SELECT expires_at FROM leases WHERE state = 'held'")
      .get() as { expires_at: number };
    return row.expires_at;
  } finally {
    db.close();
  }
}

describe("shared-owner acquisition", () => {
  it("joins the same owner's waiting or held row and keeps it on joined release", async () => {
    const dir = makeTmp("lease-join-");
    const dbPath = path.join(dir, "leases.sqlite");
    const probes = fixedProbes([5000, 6000]);
    const holder = await acquireLease(gateRequest("tests-gate", 1), {
      dbPath,
      os: probes,
      pid: 6000,
    });
    const creator = acquireLease(
      { ...gateRequest("tests-gate", 1), waitLimitMs: 5_000 },
      { dbPath, os: probes, pid: 5000, joinOwner: true },
    );
    await waitFor(
      () =>
        readLeaseStoreStatus({ dbPath, os: probes }).waiting.some((row) =>
          row.semaphores.some((sem) => sem.name === "tests-gate"),
        )
          ? true
          : undefined,
      "shared owner waiting row",
    );
    const joiner = acquireLease(
      { ...gateRequest("tests-gate", 1), waitLimitMs: 120 },
      { dbPath, os: probes, pid: 5000, joinOwner: true },
    );
    await expect(joiner).rejects.toBeInstanceOf(LeaseWaitTimeoutError);
    const waiting = readLeaseStoreStatus({
      dbPath,
      os: probes,
    }).waiting.filter((row) =>
      row.semaphores.some((sem) => sem.name === "tests-gate"),
    );
    expect(waiting).toHaveLength(1);
    expect(waiting[0]?.ownerPid).toBe(5000);

    await holder.release();
    const own = await creator;
    const joined = await acquireLease(gateRequest("tests-gate", 1), {
      dbPath,
      os: probes,
      pid: 5000,
      joinOwner: true,
    });
    expect(joined.id).toBe(own.id);
    expect(readLeaseStoreStatus({ dbPath, os: probes }).holds).toHaveLength(1);
    await joined.release();
    expect(readLeaseStoreStatus({ dbPath, os: probes }).holds).toHaveLength(1);
    await own.release();
    expect(readLeaseStoreStatus({ dbPath, os: probes }).holds).toHaveLength(0);
  });

  it("does not join a different semaphore set", async () => {
    const dir = makeTmp("lease-join-diff-");
    const dbPath = path.join(dir, "leases.sqlite");
    const probes = fixedProbes([5000]);
    const first = await acquireLease(gateRequest("tests-gate", 2), {
      dbPath,
      os: probes,
      pid: 5000,
      joinOwner: true,
    });
    const other = await acquireLease(gateRequest("other-gate", 1), {
      dbPath,
      os: probes,
      pid: 5000,
      joinOwner: true,
    });
    expect(other.id).not.toBe(first.id);
    expect(readLeaseStoreStatus({ dbPath, os: probes }).holds).toHaveLength(2);
    await other.release();
    await first.release();
  });

  it("joins one row when concurrent processes acquire for the same owner", async () => {
    const dir = makeTmp("lease-join-race-");
    const dbPath = path.join(dir, "leases.sqlite");
    const ownerPid = process.pid;
    const script = `
      import { acquireLease } from ${JSON.stringify(STORE_MODULE)};
      await acquireLease(
        { semaphores: [{ name: "tests-gate", max: 2, declaredIn: "repo.yaml" }], priority: 0, waitLimitMs: 5000 },
        { dbPath: ${JSON.stringify(dbPath)}, pid: ${ownerPid}, joinOwner: true },
      );
    `;
    const runs = Array.from(
      { length: 8 },
      () =>
        new Promise<number>((resolve, reject) => {
          const child = spawn(process.execPath, ["-e", script], {
            stdio: "ignore",
            env: {
              ...process.env,
              FACTORY_LEASE_TOKEN: "",
              FACTORY_LEASE_FILE: "",
            },
          });
          child.on("error", reject);
          child.on("close", (code) => resolve(code ?? -1));
        }),
    );
    expect(await Promise.all(runs)).toEqual(new Array(8).fill(0));
    const status = readLeaseStoreStatus({ dbPath });
    expect(status.holds).toHaveLength(1);
    expect(status.holds[0]?.ownerPid).toBe(ownerPid);
    expect(releaseLeaseById(status.holds[0]!.id, { dbPath })).toBe(true);
  });

  it("renews a joined handle's heartbeat after the owner handle exits", async () => {
    const dir = makeTmp("lease-join-heartbeat-");
    const dbPath = path.join(dir, "leases.sqlite");
    const probes = fixedProbes([5000]);
    const script = `
      import { acquireLease } from ${JSON.stringify(STORE_MODULE)};
      const probes = {
        isProcessAlive: (pid) => pid === 5000,
        processStartTime: (pid) => (pid === 5000 ? "start-5000" : undefined),
        bootId: () => "boot-1",
        pidNamespace: () => "pid:[host]",
      };
      await acquireLease(
        { semaphores: [{ name: "tests-gate", max: 1, declaredIn: "repo.yaml", scope: "machine" }], priority: 0, waitLimitMs: 5000 },
        { dbPath: ${JSON.stringify(dbPath)}, os: probes, pid: 5000, heartbeatTtlMs: 100, joinOwner: true },
      );
    `;
    const exited = await new Promise<number>((resolve, reject) => {
      const child = spawn(process.execPath, ["-e", script], {
        stdio: "ignore",
        env: {
          ...process.env,
          FACTORY_LEASE_TOKEN: "",
          FACTORY_LEASE_FILE: "",
        },
      });
      child.on("error", reject);
      child.on("close", (code) => resolve(code ?? -1));
    });
    expect(exited).toBe(0);
    const readExpiry = (): number => {
      const db = new Database(dbPath, { readonly: true });
      try {
        db.exec("PRAGMA busy_timeout = 5000;");
        const row = db
          .query("SELECT expires_at FROM leases WHERE state = 'held'")
          .get() as { expires_at: number };
        return row.expires_at;
      } finally {
        db.close();
      }
    };
    const joined = await acquireLease(
      {
        semaphores: [
          {
            name: "tests-gate",
            max: 1,
            declaredIn: "repo.yaml",
            scope: "machine",
          },
        ],
        priority: 0,
        waitLimitMs: 5_000,
      },
      { dbPath, os: probes, pid: 5000, heartbeatTtlMs: 100, joinOwner: true },
    );
    const afterJoin = readExpiry();
    await waitFor(
      () => (readExpiry() > afterJoin ? true : undefined),
      "joined heartbeat renewal",
      2_000,
    );
    await joined.release();
  });

  it("renews a held lease from a worker thread through a synchronous block longer than the expiry", async () => {
    const dir = makeTmp("lease-sync-heartbeat-");
    const dbPath = path.join(dir, "leases.sqlite");
    const host = hostOs();
    const hostProbes: LeaseOsProbes = {
      isProcessAlive: (pid) => host.isProcessAlive(pid),
      processStartTime: (pid) => host.processStartTime(pid),
      bootId: () => host.bootId(),
      pidNamespace: () => "pid:[host]",
    };
    // Renewals run every third of the TTL; the rest is the stall a loaded host
    // may add before one looks expired.
    const lease = await acquireLease(gateRequest("tests-gate", 1), {
      dbPath,
      os: hostProbes,
      heartbeatTtlMs: 1_500,
    });
    try {
      const before = readHeldExpiresAt(dbPath);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2_500);
      const after = readHeldExpiresAt(dbPath);
      expect(after).toBeGreaterThan(before + 100);
      expect(after).toBeGreaterThan(Date.now());
      const foreignProbes: LeaseOsProbes = {
        isProcessAlive: () => false,
        processStartTime: () => undefined,
        bootId: () => host.bootId(),
        pidNamespace: () => "pid:[other]",
        isProcessAliveInNamespace: () => undefined,
      };
      expect(
        readLeaseStoreStatus({
          dbPath,
          os: foreignProbes,
          now: () => Date.now(),
        }).holds,
      ).toHaveLength(1);
    } finally {
      await lease.release();
    }
  });

  it("reports a lost lease row to onLeaseLost", async () => {
    const dir = makeTmp("lease-lost-row-");
    const dbPath = path.join(dir, "leases.sqlite");
    const lost: LeaseLostError[] = [];
    const lease = await acquireLease(gateRequest("tests-gate", 1), {
      dbPath,
      heartbeatTtlMs: 100,
      onLeaseLost: (error) => lost.push(error),
    });
    try {
      expect(releaseLeaseById(lease.id, { dbPath })).toBe(true);
      await waitFor(
        () => (lost.length > 0 ? lost[0] : undefined),
        "lease lost report",
        3_000,
      );
      expect(lost[0]).toBeInstanceOf(LeaseLostError);
      expect(lost[0]?.message).toContain(`lease ${lease.id} lost`);
    } finally {
      await lease.release();
    }
  });
});

async function waitFor<T>(
  check: () => T | undefined,
  label: string,
  timeoutMs = 10_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = check();
    if (value !== undefined) return value;
    if (Date.now() >= deadline) {
      throw new Error(`timed out waiting for ${label}`);
    }
    await Bun.sleep(15);
  }
}
