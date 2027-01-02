/**
 * Raw-run lease invariants (`bun test` preload admission):
 *
 * 1. Owner: one invocation owns one lease row keyed by the top bun test pid.
 *    Parallel workers and nested invocations join that row (`joinOwner`) and
 *    never acquire a second unit; an invocation covered by an outer lease
 *    acquires no row and releases nothing it did not create.
 * 2. Renewal: the owner process's worker-thread heartbeat renews
 *    `heartbeat_at`/`expires_at` even while its event loop is blocked. Renewal
 *    matches id + token; a vanished or mismatched row is lease loss.
 * 3. Release: a handle releases only its own row, matching both id and token.
 *    A fresh store whose first row reuses the same numeric id is untouched by
 *    the old handle's release. Run end releases the raw row and removes its
 *    per-invocation request/refusal state.
 * 4. Death and namespaces: a same-namespace dead owner is pruned immediately
 *    (ESRCH), and a reused pid does not count as alive. For a foreign PID
 *    namespace, unreadable/unknown `/proc` state (permission errors, invisible
 *    descendants) is unknown: a fresh heartbeat keeps the row alive, and a
 *    waiter voids it once it saw the expired heartbeat stay unchanged for
 *    another full TTL. Killed and parallel sandbox runs therefore free capacity
 *    by expiry without depending on `/proc/1` visibility. A heartbeat-less
 *    foreign row stays until a process that can see its namespace finds
 *    nothing alive in it.
 * 5. Lost lease: a held row vanishing or changing token is an infrastructure
 *    fault, never a green run. Raw admission exits 126; the tests-gate runner
 *    aborts and reaps its child group before reporting and exiting 126; a
 *    kernel gate aborts and reaps its command and returns an infra gate
 *    failure without setting the kernel process exit code.
 * 6. Shared state: per-invocation request/refusal state lives in a 0700
 *    per-user directory. Reads accept only bounded regular files (never
 *    symlinks or FIFOs), malformed/null JSON is ignored, dead-owner entries
 *    are swept, and live or unknown-owner entries are kept.
 */
import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { removeFileSync } from "../../src/core/fs-retry.js";
import {
  acquireLease,
  readLeaseStoreStatus,
} from "../../src/core/lease-store.js";
import type { LeaseOsProbes } from "../../src/core/lease-store-types.js";
import { hostOs } from "../../src/core/os/index.js";
import {
  gateHolders,
  runFixtureTest,
  setupGateFixture,
  writePassingTest,
} from "../helpers/clean-env-fixture.js";
import { waitFor } from "../helpers/lease-process.js";
import { makeTmp } from "../helpers/tmp.js";
import { rawStateDirectory } from "./raw-run-state.js";

const containerProbes: LeaseOsProbes = {
  isProcessAlive: (pid) => pid === 2,
  processStartTime: (pid) => (pid === 2 ? "c-2" : undefined),
  bootId: () => "boot-1",
  pidNamespace: () => "pid:[container]",
};

function hostProbes(
  isProcessAliveInNamespace: () => boolean | undefined,
): LeaseOsProbes {
  return {
    isProcessAlive: () => false,
    processStartTime: () => undefined,
    bootId: () => "boot-1",
    pidNamespace: () => "pid:[host]",
    isProcessAliveInNamespace,
  };
}

describe("raw-run lease invariants", () => {
  it("keeps a fresh foreign lease when namespace probing is unknown and frees it after expiry", async () => {
    const dir = makeTmp("lease-invariant-unknown-");
    const dbPath = path.join(dir, "leases.sqlite");
    const holder = await acquireLease(
      {
        semaphores: [{ name: "inv-unknown", max: 1, declaredIn: "repo.yaml" }],
        priority: 0,
        waitLimitMs: 1_000,
      },
      {
        dbPath,
        os: containerProbes,
        pid: 2,
        now: () => 1_000,
        heartbeatTtlMs: false,
      },
    );
    const db = new Database(dbPath);
    try {
      db.query(
        "UPDATE leases SET heartbeat_at = ?, expires_at = ? WHERE id = ?",
      ).run(1_000, 1_500, holder.id);
    } finally {
      db.close();
    }
    try {
      const unknown = hostProbes(() => undefined);
      const reused = hostProbes(() => false);
      expect(
        readLeaseStoreStatus({ dbPath, os: unknown, now: () => 1_499 }).holds,
      ).toHaveLength(1);
      expect(
        readLeaseStoreStatus({ dbPath, os: reused, now: () => 1_499 }).holds,
      ).toHaveLength(0);
      // The reclaimer's own row is judged by these probes too.
      const reclaimer = { ...unknown, isProcessAlive: () => true };
      await using reclaimed = await acquireLease(
        {
          semaphores: [
            { name: "inv-unknown", max: 1, declaredIn: "repo.yaml" },
          ],
          priority: 0,
          waitLimitMs: 60_000,
        },
        { dbPath, os: reclaimer, now: () => 1_500, pollMs: 10 },
      );
      expect(
        readLeaseStoreStatus({ dbPath, os: reclaimer }).holds.map((h) => h.id),
      ).toEqual([reclaimed.id]);
    } finally {
      await holder.release();
    }
  });

  it("releases a handle only while its id and token still match", async () => {
    const dir = makeTmp("lease-invariant-release-");
    const dbPath = path.join(dir, "leases.sqlite");
    const request = {
      semaphores: [{ name: "inv-token", max: 1, declaredIn: "repo.yaml" }],
      priority: 0,
      waitLimitMs: 1_000,
    };
    const first = await acquireLease(request, {
      dbPath,
      heartbeatTtlMs: false,
    });
    for (const suffix of ["", "-wal", "-shm"]) {
      removeFileSync(`${dbPath}${suffix}`, 60);
    }
    const replacement = await acquireLease(request, {
      dbPath,
      heartbeatTtlMs: false,
    });
    try {
      expect(replacement.id).toBe(first.id);
      expect(replacement.token).not.toBe(first.token);
      await first.release();
      const holds = readLeaseStoreStatus({ dbPath }).holds;
      expect(holds).toHaveLength(1);
      expect(holds[0]?.id).toBe(replacement.id);
    } finally {
      await replacement.release();
    }
  });

  it("keeps state in a private directory and ignores malformed, special and unknown-owner entries", () => {
    const fixture = setupGateFixture({ max: 1 });
    const tempRoot = path.join(fixture.dir, "tmp");
    fs.mkdirSync(tempRoot, { recursive: true });
    const stateDir = rawStateDirectory(tempRoot);
    fs.mkdirSync(stateDir, { mode: 0o700 });
    const host = hostOs();
    const deadOwner = {
      pid: 2_147_000_000,
      startTime: "dead-start",
      pidNs: host.pidNamespace?.() ?? "",
      bootId: host.bootId() ?? "",
    };
    const foreignOwner = {
      pid: 123,
      startTime: "foreign-start",
      pidNs: "pid:[foreign-raw-state]",
      bootId: host.bootId() ?? "",
    };
    const stateFile = (name: string) => path.join(stateDir, name);
    const staleRequest = stateFile("factory-raw-gate-dead.request.json");
    const staleRefused = stateFile("factory-raw-gate-dead.refused.json");
    fs.writeFileSync(
      staleRequest,
      JSON.stringify({ version: 1, request: null, owner: deadOwner }),
    );
    fs.writeFileSync(
      staleRefused,
      JSON.stringify({ line: "stale refusal", owner: deadOwner }),
    );
    const foreignRequest = stateFile("factory-raw-gate-foreign.request.json");
    fs.writeFileSync(
      foreignRequest,
      JSON.stringify({ version: 1, request: null, owner: foreignOwner }),
    );
    const nullRequest = stateFile("factory-raw-gate-null.request.json");
    const nullRefused = stateFile("factory-raw-gate-null.refused.json");
    const arrayRequest = stateFile("factory-raw-gate-array.request.json");
    fs.writeFileSync(nullRequest, "null");
    fs.writeFileSync(nullRefused, "null");
    fs.writeFileSync(arrayRequest, "[]");
    const linkTarget = path.join(tempRoot, "outside-target.json");
    fs.writeFileSync(
      linkTarget,
      JSON.stringify({ version: 1, request: null, owner: deadOwner }),
    );
    const linkRequest = stateFile("factory-raw-gate-link.request.json");
    try {
      fs.symlinkSync(linkTarget, linkRequest);
    } catch {
      // Windows without symlink privilege.
    }
    const fifoFiles: string[] = [];
    const makeFifo = (file: string) => {
      if (process.platform === "win32" || !Bun.which("mkfifo")) return;
      const made = spawnSync("mkfifo", [file]);
      if (made.status === 0) fifoFiles.push(file);
    };
    makeFifo(stateFile("factory-raw-gate-fifo.request.json"));
    makeFifo(stateFile("factory-raw-gate-fifo.refused.json"));
    const sharedFifo = path.join(
      tempRoot,
      "factory-raw-gate-shared.request.json",
    );
    makeFifo(sharedFifo);
    writePassingTest(fixture.dir, "state.test.ts");

    const result = runFixtureTest(fixture, ["state.test.ts"], {
      TMPDIR: tempRoot,
    });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    expect(fs.existsSync(staleRequest)).toBe(false);
    expect(fs.existsSync(staleRefused)).toBe(false);
    expect(fs.existsSync(foreignRequest)).toBe(true);
    expect(fs.existsSync(nullRequest)).toBe(true);
    expect(fs.existsSync(nullRefused)).toBe(true);
    expect(fs.existsSync(arrayRequest)).toBe(true);
    if (fs.existsSync(linkRequest))
      expect(fs.lstatSync(linkRequest).isSymbolicLink()).toBe(true);
    expect(fs.existsSync(linkTarget)).toBe(true);
    for (const fifo of fifoFiles) expect(fs.existsSync(fifo)).toBe(true);
    const stat = fs.lstatSync(stateDir);
    expect(stat.isDirectory()).toBe(true);
    expect(stat.isSymbolicLink()).toBe(false);
    if (process.platform !== "win32" && typeof process.getuid === "function") {
      expect(stat.uid).toBe(process.getuid());
      expect(stat.mode & 0o777).toBe(0o700);
    }
    expect(
      fs
        .readdirSync(stateDir)
        .filter(
          (name) =>
            !name.includes("dead") &&
            !name.includes("foreign") &&
            !name.includes("null") &&
            !name.includes("array") &&
            !name.includes("link") &&
            !name.includes("fifo"),
        ),
    ).toEqual([]);
    expect(gateHolders(fixture.dbPath)).toEqual([]);
  });

  it("renews a live foreign holder's heartbeat while namespace probing is unknown", async () => {
    const dbPath = path.join(
      makeTmp("lease-invariant-renew-"),
      "leases.sqlite",
    );
    const live = await acquireLease(
      {
        semaphores: [{ name: "inv-live", max: 1, declaredIn: "repo.yaml" }],
        priority: 0,
        waitLimitMs: 1_000,
      },
      { dbPath, os: containerProbes, pid: 2, heartbeatTtlMs: 150 },
    );
    const expiry = (): number => {
      const db = new Database(dbPath, { readonly: true });
      db.exec("PRAGMA busy_timeout = 5000;");
      try {
        const row = db
          .query("SELECT expires_at FROM leases WHERE id = ?")
          .get(live.id) as { expires_at: number };
        return row.expires_at;
      } finally {
        db.close();
      }
    };
    const initial = expiry();
    try {
      await waitFor(
        () => (expiry() > initial ? true : undefined),
        "foreign holder heartbeat renewed",
        5_000,
      );
      const renewed = expiry();
      // The 150ms TTL can lapse between renewal observation and the status
      // read on a loaded host; freezing now inside the renewed window keeps
      // the assertion about visibility, not wall-clock luck.
      expect(
        readLeaseStoreStatus({
          dbPath,
          os: hostProbes(() => undefined),
          now: () => renewed - 1,
        }).holds,
      ).toHaveLength(1);
    } finally {
      await live.release();
    }
  });
});
