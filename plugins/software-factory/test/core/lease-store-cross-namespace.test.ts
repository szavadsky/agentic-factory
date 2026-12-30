import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { removeTreeSync } from "../../src/core/fs-retry.js";
import {
  acquireLease,
  readLeaseStoreStatus,
} from "../../src/core/lease-store.js";
import {
  deleteLeaseRows,
  readLeaseRowState,
} from "../../src/core/lease-store-db.js";
import { probeDeadLeaseIds } from "../../src/core/lease-store-owner.js";
import type { LeaseOsProbes } from "../../src/core/lease-store-types.js";
import { hostOs } from "../../src/core/os/index.js";
import {
  readLine,
  waitFor,
  waitForExpiryPast,
} from "../helpers/lease-process.js";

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
    removeTreeSync(dir);
  }
});

describe("cross-namespace lease liveness and expiry", () => {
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
  const request = {
    semaphores: [{ name: "xns", max: 1, declaredIn: "repo.yaml" }],
    priority: 0,
    waitLimitMs: 60_000,
  };

  /** A foreign holder nothing renews, with a heartbeat of 1000 expiring at 1600. */
  async function deadForeignHolder(dbPath: string): Promise<number> {
    const holder = await acquireLease(request, {
      dbPath,
      os: containerProbes,
      pid: 2,
      now: () => 1_000,
      heartbeatTtlMs: false,
    });
    writeHeartbeat(dbPath, holder.id, 1_000);
    return holder.id;
  }

  function writeHeartbeat(dbPath: string, id: number, at: number): void {
    const db = new Database(dbPath);
    try {
      db.query(
        "UPDATE leases SET heartbeat_at = ?, expires_at = ? WHERE id = ?",
      ).run(at, at + 600, id);
    } finally {
      db.close();
    }
  }

  it("spares an expired foreign row until its heartbeat stayed put for another TTL", async () => {
    const dbPath = path.join(makeTempDir("lease-xns-grace-"), "leases.sqlite");
    const id = await deadForeignHolder(dbPath);
    const db = new Database(dbPath);
    try {
      const expired = new Map<number, { heartbeatAt: number; since: number }>();
      const probe = (now: number) =>
        probeDeadLeaseIds(db, hostProbes, now, expired);
      // Unexpired, then just expired: a waiter woken by a resume lands here.
      expect(probe(1_599)).toEqual([]);
      expect(probe(5_000)).toEqual([]);
      writeHeartbeat(dbPath, id, 1_200);
      const renewedAt = performance.now();
      const dead = await waitFor(() => {
        const rows = probe(5_000);
        return rows.length > 0 ? rows : undefined;
      }, "unchanged heartbeat declared dead");
      expect(performance.now() - renewedAt).toBeGreaterThanOrEqual(600);
      // A renewal committed after the probe saves the row.
      writeHeartbeat(dbPath, id, 1_400);
      deleteLeaseRows(db, dead);
      expect(readLeaseRowState(db, id)?.state).toBe("held");
    } finally {
      db.close();
    }
  });

  it("frees a dead foreign-namespace holder's permit to a waiter", async () => {
    const dbPath = path.join(makeTempDir("lease-xns-dead-"), "leases.sqlite");
    await deadForeignHolder(dbPath);
    await using lease = await acquireLease(request, {
      dbPath,
      os: hostProbes,
      pid: 100,
      now: () => 1_600,
      pollMs: 10,
    });
    expect(
      readLeaseStoreStatus({ dbPath, os: hostProbes }).holds.map((h) => h.id),
    ).toEqual([lease.id]);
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
      await waitForExpiryPast(
        dbPath,
        "waiting",
        "foreign waiter heartbeat renewed",
        1_100,
      );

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
    try {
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
    } finally {
      raw.close();
    }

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
