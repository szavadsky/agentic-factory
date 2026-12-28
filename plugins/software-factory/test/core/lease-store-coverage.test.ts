import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  acquireLease,
  isSemaphoreCovered,
  LeaseWaitTimeoutError,
  readLeaseStoreStatus,
  releaseLeaseById,
} from "../../src/core/lease-store.js";
import type { LeaseOsProbes } from "../../src/core/lease-store-types.js";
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

describe("tests-gate lease coverage query", () => {
  it("is false for a missing store and never creates one", () => {
    const dir = makeTmp("lease-coverage-missing-");
    const dbPath = path.join(dir, "leases.sqlite");
    expect(
      isSemaphoreCovered({ name: "tests-gate", scope: "machine" }, { dbPath }),
    ).toBe(false);
    expect(fs.existsSync(dbPath)).toBe(false);
  });

  it("matches tokens, lease files, inheritable ancestry and bound children, ignoring dead rows", async () => {
    const dir = makeTmp("lease-coverage-");
    const dbPath = path.join(dir, "leases.sqlite");
    const leaseFile = path.join(dir, "outer-lease.json");
    const probes = fixedProbes([1000, 2000, 3000]);
    const target = { name: "tests-gate", scope: "machine" };
    const outer = await acquireLease(gateRequest(), {
      dbPath,
      os: probes,
      pid: 2000,
      inheritable: true,
      writeLeaseFile: leaseFile,
    });
    const bound = await acquireLease(gateRequest("bound-gate", 1), {
      dbPath,
      os: probes,
      pid: 1000,
      inheritable: false,
    });
    bound.bindChild(3000);

    // Token and lease-file coverage, independent of pid ancestry.
    expect(
      isSemaphoreCovered(target, {
        dbPath,
        os: probes,
        pid: 9000,
        outerTokens: [outer.token],
      }),
    ).toBe(true);
    expect(
      isSemaphoreCovered(target, {
        dbPath,
        os: probes,
        pid: 9000,
        leaseFile,
      }),
    ).toBe(true);
    expect(
      isSemaphoreCovered(target, {
        dbPath,
        os: probes,
        pid: 9000,
        outerTokens: ["not-a-token"],
      }),
    ).toBe(false);
    expect(
      isSemaphoreCovered(
        { name: "tests-gate", scope: "other-repo" },
        { dbPath, os: probes, pid: 9000, outerTokens: [outer.token] },
      ),
    ).toBe(false);

    // Inheritable ancestry covers strict descendants only.
    expect(isSemaphoreCovered(target, { dbPath, os: probes, pid: 3000 })).toBe(
      true,
    );
    expect(isSemaphoreCovered(target, { dbPath, os: probes, pid: 2000 })).toBe(
      false,
    );
    expect(isSemaphoreCovered(target, { dbPath, os: probes, pid: 1000 })).toBe(
      false,
    );

    // Bound child coverage needs the exact child process and its start token.
    expect(
      isSemaphoreCovered(
        { name: "bound-gate", scope: "machine" },
        { dbPath, os: probes, pid: 3000 },
      ),
    ).toBe(true);
    expect(
      isSemaphoreCovered(
        { name: "bound-gate", scope: "machine" },
        { dbPath, os: probes, pid: 2000 },
      ),
    ).toBe(false);

    // A dead owner's row does not cover, and the read-only check leaves the row.
    const deadProbes = fixedProbes([3000]);
    expect(
      isSemaphoreCovered(target, {
        dbPath,
        os: deadProbes,
        pid: 9000,
        outerTokens: [outer.token],
      }),
    ).toBe(false);
    const raw = new Database(dbPath, { readonly: true });
    try {
      const count = raw
        .query<{ count: number }, [string]>(
          "SELECT COUNT(*) AS count FROM leases WHERE token = ?",
        )
        .get(outer.token)?.count;
      expect(count).toBe(1);
    } finally {
      raw.close();
    }
  });
});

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
    const other = await acquireLease(gateRequest("tests-gate-slow", 1), {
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
