import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  acquireLease,
  readLeaseStoreStatus,
} from "../../src/core/lease-store.js";
import type { LeaseOsProbes } from "../../src/core/lease-store-types.js";
import { hostOs } from "../../src/core/os/index.js";
import { readLine, waitFor } from "../helpers/lease-process.js";

const STORE_MODULE = path.resolve(
  import.meta.dir,
  "../../src/core/lease-store.ts",
);
const OS_MODULE = path.resolve(import.meta.dir, "../../src/core/os/index.ts");
const BWRAP = Bun.which("bwrap");

const tempDirs: string[] = [];
const spawned: ReturnType<typeof Bun.spawn>[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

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
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("cross-namespace lease liveness and expiry", () => {
  it("prunes a dead foreign-namespace holder after expiry and spares it before expiry", async () => {
    const dir = makeTempDir("lease-xns-expiry-");
    const dbPath = path.join(dir, "leases.sqlite");
    const containerProbes: LeaseOsProbes = {
      isProcessAlive: (pid) => pid === 2,
      processStartTime: (pid) => (pid === 2 ? "c-2" : undefined),
      bootId: () => "boot-1",
      pidNamespace: () => "pid:[container]",
    };
    const hostProbes: LeaseOsProbes = {
      isProcessAlive: (pid) => pid === 100,
      processStartTime: (pid) => (pid === 100 ? "h-100" : undefined),
      bootId: () => "boot-1",
      pidNamespace: () => "pid:[host]",
      isProcessAliveInNamespace: () => undefined,
    };

    const deadHolder = await acquireLease(
      {
        semaphores: [{ name: "xns", max: 1, declaredIn: "container.yaml" }],
        priority: 0,
        waitLimitMs: 1_000,
      },
      {
        dbPath,
        os: containerProbes,
        pid: 2,
        now: () => 1_000,
        heartbeatTtlMs: 500,
      },
    );

    // Before expiry, host cannot prune the foreign holder.
    expect(
      readLeaseStoreStatus({ dbPath, os: hostProbes, now: () => 1_499 }).holds,
    ).toHaveLength(1);

    // Once expiry passes with no visible live process in that namespace, host
    // prunes the dead row and acquires the freed permit immediately.
    expect(
      readLeaseStoreStatus({ dbPath, os: hostProbes, now: () => 1_500 }).holds,
    ).toHaveLength(0);
    const hostLease = await acquireLease(
      {
        semaphores: [{ name: "xns", max: 1, declaredIn: "host.yaml" }],
        priority: 0,
        waitLimitMs: 500,
      },
      { dbPath, os: hostProbes, pid: 100, now: () => 1_500 },
    );
    expect(hostLease.ownerPid).toBe(100);
    expect(
      readLeaseStoreStatus({ dbPath, os: hostProbes, now: () => 1_500 }).holds,
    ).toHaveLength(1);

    await hostLease.release();
    await deadHolder.release();
  });

  it("prunes a dead foreign-namespace waiter after expiry", async () => {
    const dir = makeTempDir("lease-xns-waiter-");
    const dbPath = path.join(dir, "leases.sqlite");
    const hostProbes: LeaseOsProbes = {
      isProcessAlive: (pid) => pid === 100,
      processStartTime: (pid) => (pid === 100 ? "h-100" : undefined),
      bootId: () => "boot-1",
      pidNamespace: () => "pid:[host]",
      isProcessAliveInNamespace: () => undefined,
    };
    const containerProbes: LeaseOsProbes = {
      isProcessAlive: (pid) => pid === 2,
      processStartTime: (pid) => (pid === 2 ? "c-2" : undefined),
      bootId: () => "boot-1",
      pidNamespace: () => "pid:[container]",
    };

    let hostClock = 1_000;
    const holder = await acquireLease(
      {
        semaphores: [{ name: "xns-q", max: 1, declaredIn: "host.yaml" }],
        priority: 0,
        waitLimitMs: 1_000,
      },
      { dbPath, os: hostProbes, pid: 100, now: () => hostClock },
    );

    const waiterPromise = acquireLease(
      {
        semaphores: [{ name: "xns-q", max: 1, declaredIn: "container.yaml" }],
        priority: 0,
        waitLimitMs: 2_000,
      },
      {
        dbPath,
        os: containerProbes,
        pid: 2,
        now: () => 1_000,
        heartbeatTtlMs: 300,
        pollMs: 50,
      },
    );

    await waitFor(
      () =>
        readLeaseStoreStatus({ dbPath, os: hostProbes, now: () => 1_100 })
          .waiting.length === 1
          ? true
          : undefined,
      "foreign waiter queued",
    );

    expect(
      readLeaseStoreStatus({ dbPath, os: hostProbes, now: () => 1_299 })
        .waiting,
    ).toHaveLength(1);
    expect(
      readLeaseStoreStatus({ dbPath, os: hostProbes, now: () => 1_300 })
        .waiting,
    ).toHaveLength(0);

    // Release triggers pruneDeadLeases at 1_300, removing the expired waiter.
    hostClock = 1_300;
    await holder.release();
    await expect(waiterPromise).rejects.toThrow("vanished while waiting");
  });

  it("renews a live foreign-namespace waiter's heartbeat past its initial TTL", async () => {
    const dir = makeTempDir("lease-xns-waiter-live-");
    const dbPath = path.join(dir, "leases.sqlite");
    const hostProbes: LeaseOsProbes = {
      isProcessAlive: (pid) => pid === 100,
      processStartTime: (pid) => (pid === 100 ? "h-100" : undefined),
      bootId: () => "boot-1",
      pidNamespace: () => "pid:[host]",
      isProcessAliveInNamespace: () => undefined,
    };
    const containerProbes: LeaseOsProbes = {
      isProcessAlive: (pid) => pid === 2,
      processStartTime: (pid) => (pid === 2 ? "c-2" : undefined),
      bootId: () => "boot-1",
      pidNamespace: () => "pid:[container]",
    };

    let hostClock = 1_000;
    const holder = await acquireLease(
      {
        semaphores: [{ name: "xns-q-live", max: 1, declaredIn: "host.yaml" }],
        priority: 0,
        waitLimitMs: 5_000,
      },
      { dbPath, os: hostProbes, pid: 100, now: () => hostClock },
    );

    const abort = new AbortController();
    let waiterClock = 1_000;
    const waiterPromise = acquireLease(
      {
        semaphores: [
          { name: "xns-q-live", max: 1, declaredIn: "container.yaml" },
        ],
        priority: 0,
        waitLimitMs: 10_000,
      },
      {
        dbPath,
        os: containerProbes,
        pid: 2,
        now: () => waiterClock,
        heartbeatTtlMs: 100,
        pollMs: 25,
        signal: abort.signal,
      },
    );

    try {
      await waitFor(
        () =>
          readLeaseStoreStatus({ dbPath, os: hostProbes, now: () => 1_000 })
            .waiting.length === 1
            ? true
            : undefined,
        "foreign waiter queued",
      );

      // Past the initial expiry (1_100), the live waiter must keep renewing its heartbeat.
      waiterClock = 1_200;
      const db = new Database(dbPath, { readonly: true });
      try {
        db.exec("PRAGMA busy_timeout = 5000");
        await waitFor(() => {
          const row = db
            .query(`SELECT expires_at FROM leases WHERE state = 'waiting'`)
            .get() as { expires_at: number } | undefined;
          return (row?.expires_at ?? 0) > 1_100 ? true : undefined;
        }, "foreign waiter heartbeat renewed");
      } finally {
        db.close();
      }

      hostClock = 1_200;
      expect(
        readLeaseStoreStatus({ dbPath, os: hostProbes, now: () => hostClock })
          .waiting,
      ).toHaveLength(1);

      await holder.release();
      const waiter = await waiterPromise;
      expect(waiter.ownerPid).toBe(2);
    } finally {
      abort.abort();
      const settled = waiterPromise.catch(() => undefined);
      await holder.release();
      const waiter = await settled;
      await waiter?.release();
    }
  });

  it("spares a live cross-namespace holder whose heartbeat is renewed past its initial TTL", async () => {
    const dir = makeTempDir("lease-xns-live-");
    const dbPath = path.join(dir, "leases.sqlite");
    const containerProbes: LeaseOsProbes = {
      isProcessAlive: (pid) => pid === 2,
      processStartTime: (pid) => (pid === 2 ? "c-2" : undefined),
      bootId: () => "boot-1",
      pidNamespace: () => "pid:[container]",
    };
    const hostProbes: LeaseOsProbes = {
      isProcessAlive: () => false,
      processStartTime: () => undefined,
      bootId: () => "boot-1",
      pidNamespace: () => "pid:[host]",
      isProcessAliveInNamespace: () => undefined,
    };

    const live = await acquireLease(
      {
        semaphores: [
          { name: "xns-live", max: 1, declaredIn: "container.yaml" },
        ],
        priority: 0,
        waitLimitMs: 1_000,
      },
      { dbPath, os: containerProbes, pid: 2, heartbeatTtlMs: 150 },
    );
    await Bun.sleep(260);
    expect(readLeaseStoreStatus({ dbPath, os: hostProbes }).holds).toHaveLength(
      1,
    );

    await live.release();
    expect(readLeaseStoreStatus({ dbPath, os: hostProbes }).holds).toHaveLength(
      0,
    );
  });
});

describe("cross-namespace namespace probing and container reclamation", () => {
  it("consults namespace-aware probing for expired heartbeats, PID reuse, and preserves legacy rows", async () => {
    const dir = makeTempDir("lease-xns-probe-");
    const dbPath = path.join(dir, "leases.sqlite");
    const containerProbes: LeaseOsProbes = {
      isProcessAlive: (pid) => pid === 2,
      processStartTime: (pid) => (pid === 2 ? "c-2" : undefined),
      bootId: () => "boot-1",
      pidNamespace: () => "pid:[container]",
    };

    const stalled = await acquireLease(
      {
        semaphores: [{ name: "xns-stalled", max: 1, declaredIn: "c.yaml" }],
        priority: 0,
        waitLimitMs: 1_000,
      },
      {
        dbPath,
        os: containerProbes,
        pid: 2,
        now: () => 1_000,
        heartbeatTtlMs: 100,
      },
    );

    const aliveHost: LeaseOsProbes = {
      isProcessAlive: () => false,
      processStartTime: () => undefined,
      bootId: () => "boot-1",
      pidNamespace: () => "pid:[host]",
      isProcessAliveInNamespace: () => true,
    };
    // Stalled live holder visible in child namespace must not be pruned even after expiry.
    expect(
      readLeaseStoreStatus({ dbPath, os: aliveHost, now: () => 2_000 }).holds,
    ).toHaveLength(1);

    const reusedHost: LeaseOsProbes = {
      ...aliveHost,
      isProcessAliveInNamespace: () => false,
    };
    // Reused PID in visible namespace is pruned after expiry.
    expect(
      readLeaseStoreStatus({ dbPath, os: reusedHost, now: () => 2_000 }).holds,
    ).toHaveLength(0);

    // Same-namespace live holder is never pruned even when its expiry elapsed.
    expect(
      readLeaseStoreStatus({ dbPath, os: containerProbes, now: () => 2_000 })
        .holds,
    ).toHaveLength(1);

    await stalled.release();

    // Legacy cross-namespace row without expiry stays conservative when invisible.
    const raw = new Database(dbPath);
    raw
      .query(
        `INSERT INTO leases
           (owner_pid, owner_start_time, owner_boot_id, pid_ns, priority,
            enqueued_at, granted_at, state, wait_limit_ms, heartbeat_at, expires_at)
         VALUES (?, ?, ?, ?, 0, 1000, 1000, 'held', 1000, NULL, NULL)`,
      )
      .run(42, "s-42", "boot-1", "pid:[container]");
    raw
      .query(
        `INSERT INTO lease_semaphores
           (lease_id, scope, name, max, declared_in)
         VALUES (last_insert_rowid(), 'machine', 'legacy-xns', 1, 'legacy.yaml')`,
      )
      .run();
    raw.close();

    const invisibleHost: LeaseOsProbes = {
      isProcessAlive: () => false,
      processStartTime: () => undefined,
      bootId: () => "boot-1",
      pidNamespace: () => "pid:[host]",
      isProcessAliveInNamespace: () => undefined,
    };
    expect(
      readLeaseStoreStatus({ dbPath, os: invisibleHost, now: () => 99_999 })
        .holds,
    ).toHaveLength(1);
  });

  it.skipIf(!BWRAP)(
    "frees permits from a SIGKILLed bwrap PID-namespace holder without any process in that namespace",
    async () => {
      const dir = makeTempDir("lease-xns-bwrap-");
      const dbPath = path.join(dir, "leases.sqlite");
      const hostPidNs = hostOs().pidNamespace?.();
      const script = path.join(dir, "holder.ts");
      fs.writeFileSync(
        script,
        `
import { acquireLease } from ${JSON.stringify(STORE_MODULE)};
import { hostOs } from ${JSON.stringify(OS_MODULE)};
const os = hostOs();
const lease = await acquireLease(
  { semaphores: [{ name: "bwrap-exp", max: 1, declaredIn: "container.yaml" }], priority: 0, waitLimitMs: 2000 },
  { dbPath: ${JSON.stringify(dbPath)}, heartbeatTtlMs: 300 },
);
console.log(JSON.stringify({
  kind: "HELD",
  id: lease.id,
  pidNs: os.pidNamespace?.(),
  pid: process.pid,
  startTime: os.processStartTime(process.pid),
}));
setInterval(() => {}, 60_000);
`,
      );
      const container = Bun.spawn(
        [
          BWRAP!,
          "--ro-bind",
          "/",
          "/",
          "--bind",
          dir,
          dir,
          "--dev",
          "/dev",
          "--proc",
          "/proc",
          "--unshare-pid",
          "--die-with-parent",
          "--",
          process.execPath,
          script,
        ],
        { stdout: "pipe", stderr: "pipe" },
      );
      spawned.push(container);
      const line = await readLine(
        container.stdout as ReadableStream<Uint8Array>,
        '{"kind":"HELD"',
      );
      const info = JSON.parse(line) as {
        id: number;
        pidNs: string;
        pid: number;
        startTime: string;
      };
      expect(info.pidNs).toBeDefined();
      expect(info.pidNs).not.toBe(hostPidNs);
      expect(
        hostOs().isProcessAliveInNamespace?.(
          info.pidNs,
          info.pid,
          info.startTime,
        ),
      ).toBe(true);
      expect(
        hostOs().isProcessAliveInNamespace?.(
          info.pidNs,
          info.pid,
          `${info.startTime}-stale`,
        ),
      ).toBe(false);
      expect(readLeaseStoreStatus({ dbPath }).holds).toHaveLength(1);

      container.kill("SIGKILL");
      await container.exited;
      // bwrap's child dies asynchronously via PR_SET_PDEATHSIG after the parent exits.
      await waitFor(
        () =>
          hostOs().isProcessAliveInNamespace?.(
            info.pidNs,
            info.pid,
            info.startTime,
          ) === undefined
            ? true
            : undefined,
        "bwrap container namespace gone",
        5_000,
      );

      // Host process reclaims the semaphore with no process left in that namespace.
      const reclaimed = await acquireLease(
        {
          semaphores: [{ name: "bwrap-exp", max: 1, declaredIn: "host.yaml" }],
          priority: 0,
          waitLimitMs: 3_000,
        },
        { dbPath, pollMs: 25 },
      );
      expect(reclaimed.id).not.toBe(info.id);
      expect(readLeaseStoreStatus({ dbPath }).holds.map((h) => h.id)).toEqual([
        reclaimed.id,
      ]);
      await reclaimed.release();
    },
  );
});
