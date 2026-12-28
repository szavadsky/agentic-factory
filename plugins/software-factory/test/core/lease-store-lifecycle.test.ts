import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  acquireLease,
  LeaseAbortedError,
  LeaseWaitTimeoutError,
  readLeaseStoreStatus,
  repoLeaseScope,
} from "../../src/core/lease-store.js";
import { sampleMachineResources } from "../../src/core/lease-resources.js";
import type { LeaseOsProbes } from "../../src/core/lease-store-types.js";
import { derive } from "../../src/kernel/derive.js";
import { statusSchema } from "../../src/kernel/status-schema.js";
import { buildStatus } from "../../src/kernel/status.js";

const tempDirs: string[] = [];

function makeTempDir(prefix = "lease-lifecycle-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeDbPath(): string {
  return path.join(makeTempDir(), "leases.sqlite");
}

function fakeProbes(
  alive: Set<number>,
  starts: Map<number, string | undefined>,
  bootId = "boot-1",
): LeaseOsProbes {
  return {
    isProcessAlive: (pid) => alive.has(pid),
    processStartTime: (pid) => starts.get(pid),
    bootId: () => bootId,
  };
}

function initGitRepo(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], {
    cwd: dir,
  });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
  fs.writeFileSync(path.join(dir, "README.md"), "ok\n");
  execFileSync("git", ["add", "."], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
}

const tick = (ms = 20): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("lease store scoping, lifecycle and validation", () => {
  it("shares repo-scoped semaphores across linked worktrees and isolates different repos", async () => {
    const root = makeTempDir("lease-repos-");
    const repoA = path.join(root, "repo-a");
    const wtA = path.join(root, "wt-a");
    const repoB = path.join(root, "repo-b");
    initGitRepo(repoA);
    initGitRepo(repoB);
    execFileSync("git", ["worktree", "add", "-q", "-b", "wt", wtA], {
      cwd: repoA,
    });

    const scopeA = repoLeaseScope(repoA);
    const scopeWtA = repoLeaseScope(wtA);
    const scopeB = repoLeaseScope(repoB);

    expect(scopeA).toBe(scopeWtA);
    expect(scopeA).not.toBe(scopeB);

    const dbPath = path.join(root, "leases.sqlite");
    const holdA = await acquireLease(
      {
        semaphores: [
          {
            name: "build",
            max: 1,
            declaredIn: path.join(repoA, ".factory/repo.yaml"),
            scope: scopeA,
          },
        ],
        priority: 0,
        waitLimitMs: 1_000,
      },
      { dbPath, pollMs: 10 },
    );

    // Different repo acquires the same name immediately with no conflict.
    const holdB = await acquireLease(
      {
        semaphores: [
          {
            name: "build",
            max: 2,
            declaredIn: path.join(repoB, ".factory/repo.yaml"),
            scope: scopeB,
          },
        ],
        priority: 0,
        waitLimitMs: 1_000,
      },
      { dbPath, pollMs: 10 },
    );
    expect(readLeaseStoreStatus({ dbPath }).conflicts).toEqual([]);

    // Linked worktree of repoA shares scopeA and waits on holdA.
    let wtGranted = false;
    const waitWt = acquireLease(
      {
        semaphores: [
          {
            name: "build",
            max: 1,
            declaredIn: path.join(wtA, ".factory/repo.yaml"),
            scope: scopeWtA,
          },
        ],
        priority: 0,
        waitLimitMs: 2_000,
      },
      { dbPath, pollMs: 10 },
    ).then((lease) => {
      wtGranted = true;
      return lease;
    });

    await tick(35);
    expect(wtGranted).toBe(false);

    await holdA.release();
    const holdWt = await waitWt;
    await holdWt.release();
    await holdB.release();
  });

  it("evicts on bootId change, spares unreadable live start time, and cleans up on abort/timeout", async () => {
    const dbPath = makeDbPath();
    const probes1 = fakeProbes(
      new Set([101, 102]),
      new Map([
        [101, "start-101"],
        [102, "start-102"],
      ]),
      "boot-1",
    );

    await acquireLease(
      {
        semaphores: [{ name: "x", max: 1, declaredIn: "a.yaml" }],
        priority: 0,
        waitLimitMs: 1_000,
      },
      { dbPath, os: probes1, pid: 101 },
    );

    // Unreadable start time on a live process must NOT evict the holder.
    const unreadable = fakeProbes(
      new Set([101, 102]),
      new Map([
        [101, undefined],
        [102, "start-102"],
      ]),
      "boot-1",
    );
    await expect(
      acquireLease(
        {
          semaphores: [{ name: "x", max: 1, declaredIn: "b.yaml" }],
          priority: 0,
          waitLimitMs: 60,
        },
        { dbPath, os: unreadable, pid: 102, pollMs: 10 },
      ),
    ).rejects.toBeInstanceOf(LeaseWaitTimeoutError);

    // Different bootId proves the old holder cannot be the same process.
    const rebooted = fakeProbes(
      new Set([101, 102]),
      new Map([
        [101, "start-101"],
        [102, "start-102"],
      ]),
      "boot-2",
    );
    const afterReboot = await acquireLease(
      {
        semaphores: [{ name: "x", max: 2, declaredIn: "b.yaml" }],
        priority: 0,
        waitLimitMs: 1_000,
      },
      { dbPath, os: rebooted, pid: 102, pollMs: 10 },
    );

    // Aborting a lower-max waiter removes it and restores the effective max.
    const abort = new AbortController();
    const abortedWait = acquireLease(
      {
        semaphores: [{ name: "x", max: 1, declaredIn: "c.yaml" }],
        priority: 0,
        waitLimitMs: 2_000,
      },
      { dbPath, os: rebooted, pid: 101, signal: abort.signal, pollMs: 10 },
    );
    await tick(25);
    abort.abort();
    await expect(abortedWait).rejects.toBeInstanceOf(LeaseAbortedError);

    // Effective max is back to 2, so a second max-2 holder fits immediately.
    const second = await acquireLease(
      {
        semaphores: [{ name: "x", max: 2, declaredIn: "b.yaml" }],
        priority: 0,
        waitLimitMs: 500,
      },
      { dbPath, os: rebooted, pid: 101, pollMs: 10 },
    );
    await second.release();
    await afterReboot.release();
  });

  it("validates inputs loudly and round-trips through statusSchema", async () => {
    const dbPath = makeDbPath();
    await expect(
      acquireLease(
        {
          semaphores: [{ name: "", max: 1, declaredIn: "a.yaml" }],
          priority: 0,
          waitLimitMs: 100,
        },
        { dbPath },
      ),
    ).rejects.toThrow("non-empty name");
    await expect(
      acquireLease(
        {
          semaphores: [{ name: "a", max: 0, declaredIn: "a.yaml" }],
          priority: 0,
          waitLimitMs: 100,
        },
        { dbPath },
      ),
    ).rejects.toThrow("positive integer max");
    await expect(
      acquireLease(
        {
          semaphores: [{ name: "a", max: 1, declaredIn: "a.yaml" }],
          minimum: { cpuPercent: 101 },
          priority: 0,
          waitLimitMs: 100,
        },
        { dbPath },
      ),
    ).rejects.toThrow("cpuPercent");

    const lease = await acquireLease(
      {
        semaphores: [{ name: "a", max: 1, declaredIn: "a.yaml" }],
        minimum: { cores: 2, memoryMb: 512, cpuPercent: 50 },
        priority: 2,
        waitLimitMs: 1_000,
      },
      {
        dbPath,
        resources: () => ({
          totalCores: 8,
          totalMemoryMb: 16_384,
          freeCores: 8,
          freeMemoryMb: 16_384,
          freeCpuPercent: 100,
        }),
      },
    );
    const leases = readLeaseStoreStatus({ dbPath });
    const doc = buildStatus({
      goal: "test-goal",
      state: derive([], []),
      tasks: [],
      records: [],
      leases,
      updatedAt: "2026-12-27T00:00:00.000Z",
    });
    expect(statusSchema.parse(doc).leases?.holds).toHaveLength(1);
    await lease.release();
  });

  it("never grants a waiter aborted before capacity frees on the next poll", async () => {
    const dbPath = makeDbPath();
    const holder = await acquireLease(
      {
        semaphores: [{ name: "x", max: 1, declaredIn: "a.yaml" }],
        priority: 0,
        waitLimitMs: 1_000,
      },
      { dbPath, pollMs: 10 },
    );

    const abort = new AbortController();
    const waiter = acquireLease(
      {
        semaphores: [{ name: "x", max: 1, declaredIn: "b.yaml" }],
        priority: 0,
        waitLimitMs: 5_000,
      },
      { dbPath, signal: abort.signal, pollMs: 200 },
    );

    await tick(30);
    expect(readLeaseStoreStatus({ dbPath }).waiting).toHaveLength(1);

    // Abort and free capacity in the same turn so the waiter sees free
    // capacity when waking up on the abort signal.
    abort.abort();
    const raw = new Database(dbPath);
    try {
      raw.query("DELETE FROM leases WHERE id = ?").run(holder.id);
    } finally {
      raw.close();
    }

    await expect(waiter).rejects.toBeInstanceOf(LeaseAbortedError);
    const status = readLeaseStoreStatus({ dbPath });
    expect(status.holds).toHaveLength(0);
    expect(status.waiting).toHaveLength(0);
    await holder.release();
  });

  it("aborts when the signal fires during the initial resource sample", async () => {
    const dbPath = makeDbPath();
    const seeded = await acquireLease(
      {
        semaphores: [{ name: "x", max: 1, declaredIn: "a.yaml" }],
        priority: 0,
        waitLimitMs: 1_000,
      },
      { dbPath },
    );
    await seeded.release();

    const abort = new AbortController();
    await expect(
      acquireLease(
        {
          semaphores: [{ name: "x", max: 1, declaredIn: "b.yaml" }],
          minimum: { cores: 1 },
          priority: 0,
          waitLimitMs: 1_000,
        },
        {
          dbPath,
          signal: abort.signal,
          resources: () => {
            abort.abort();
            return {
              totalCores: 8,
              totalMemoryMb: 16_384,
              freeCores: 8,
              freeMemoryMb: 16_384,
              freeCpuPercent: 100,
            };
          },
        },
      ),
    ).rejects.toBeInstanceOf(LeaseAbortedError);

    const status = readLeaseStoreStatus({ dbPath });
    expect(status.holds).toHaveLength(0);
    expect(status.waiting).toHaveLength(0);
  });

  it("keeps the lease unreleased when release() fails so a retry frees permits", async () => {
    const dbPath = makeDbPath();
    const lease = await acquireLease(
      {
        semaphores: [{ name: "x", max: 1, declaredIn: "a.yaml" }],
        priority: 0,
        waitLimitMs: 1_000,
      },
      { dbPath },
    );

    const allFiles = [dbPath, `${dbPath}-wal`, `${dbPath}-shm`];
    try {
      for (const file of allFiles) {
        if (fs.existsSync(file)) fs.chmodSync(file, 0o444);
      }
      await expect(lease.release()).rejects.toThrow();
      expect(readLeaseStoreStatus({ dbPath }).holds).toHaveLength(1);
    } finally {
      // SQLite creates -wal/-shm inheriting the DB file's 0444 mode.
      for (const file of allFiles) {
        if (fs.existsSync(file)) fs.chmodSync(file, 0o644);
      }
    }

    await lease.release();
    expect(readLeaseStoreStatus({ dbPath }).holds).toHaveLength(0);
    // Once committed, repeated release() calls are no-ops.
    await lease.release();
    expect(readLeaseStoreStatus({ dbPath }).holds).toHaveLength(0);
  });
});

describe("lease store resource sampling interaction", () => {
  it("does not grant a CPU-bound waiter from an unsampled CPU snapshot", async () => {
    const dbPath = makeDbPath();
    const saturated = {
      totalCores: 8,
      totalMemoryMb: 16_384,
      freeCores: 6,
      freeMemoryMb: 16_384,
      freeCpuPercent: 0,
    };
    const cpuWaiter = acquireLease(
      {
        semaphores: [{ name: "cpu", max: 1, declaredIn: "local.yaml" }],
        minimum: { cpuPercent: 25 },
        priority: 0,
        waitLimitMs: 300,
      },
      { dbPath, pollMs: 10, resources: () => saturated },
    );
    await tick(30);
    expect(
      readLeaseStoreStatus({ dbPath }).waiting.some((w) =>
        w.waitingFor?.some((r) => r.kind === "cpuPercent"),
      ),
    ).toBe(true);
    const unsampled = await sampleMachineResources(
      {
        cpus: () => [
          {
            times: { user: 1, nice: 0, sys: 0, idle: 99, irq: 0 },
          },
        ],
        loadavg: () => [0, 0, 0],
        totalmem: () => 16 * 1024 * 1024 * 1024,
        freemem: () => 16 * 1024 * 1024 * 1024,
      },
      { sampleCpu: false },
    );
    expect(unsampled.freeCpuPercent).toBeUndefined();
    const memoryOnly = await acquireLease(
      {
        semaphores: [{ name: "mem", max: 1, declaredIn: "local.yaml" }],
        minimum: { memoryMb: 256 },
        priority: 0,
        waitLimitMs: 500,
      },
      { dbPath, pollMs: 10, resources: () => unsampled },
    );
    expect(
      readLeaseStoreStatus({ dbPath }).waiting.some(
        (w) =>
          w.semaphores[0]?.name === "cpu" &&
          w.waitingFor?.some((r) => r.kind === "cpuPercent"),
      ),
    ).toBe(true);
    await memoryOnly.release();
    await expect(cpuWaiter).rejects.toBeInstanceOf(LeaseWaitTimeoutError);
  });
});
