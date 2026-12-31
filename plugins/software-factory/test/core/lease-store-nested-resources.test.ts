import { afterEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { removeTreeSync } from "../../src/core/fs-retry.js";
import {
  acquireLease,
  readLeaseStoreStatus,
} from "../../src/core/lease-store.js";
import type { MachineResourceSnapshot } from "../../src/core/lease-store-types.js";
import { GATE_SEMAPHORE_TIER } from "../../src/core/semaphores-types.js";
import { waitFor } from "../helpers/lease-process.js";

const tempDirs: string[] = [];

function makeDbPath(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lease-nested-resources-"));
  tempDirs.push(dir);
  return path.join(dir, "leases.sqlite");
}

function makeSnapshot(overrides: Partial<MachineResourceSnapshot> = {}) {
  return (): MachineResourceSnapshot => ({
    totalCores: 4,
    totalMemoryMb: 8_192,
    freeCores: 4,
    freeMemoryMb: 8_192,
    freeCpuPercent: 100,
    ...overrides,
  });
}

function sumCoresHeld(dbPath: string): number {
  return readLeaseStoreStatus({ dbPath }).holds.reduce(
    (sum, hold) => sum + (hold.minimum?.cores ?? 0),
    0,
  );
}

afterEach(() => {
  while (tempDirs.length > 0) {
    removeTreeSync(tempDirs.pop()!);
  }
});

describe("nested lease resource minimums", () => {
  it("enforces a fully covered nested minimum the outer lease does not reserve", async () => {
    const dbPath = makeDbPath();
    const resources = makeSnapshot();
    const blocker = await acquireLease(
      {
        semaphores: [{ name: "U", max: 1, declaredIn: "test.yaml" }],
        minimum: { cores: 3 },
        priority: 0,
        waitLimitMs: 1_000,
      },
      { dbPath, resources, pollMs: 10 },
    );
    const outer = await acquireLease(
      {
        semaphores: [{ name: "S", max: 1, declaredIn: "test.yaml" }],
        priority: 0,
        waitLimitMs: 1_000,
      },
      { dbPath, resources, pollMs: 10 },
    );

    let settled = false;
    const nestedPromise = acquireLease(
      {
        semaphores: [{ name: "S", max: 1, declaredIn: "test.yaml" }],
        minimum: { cores: 2 },
        priority: 0,
        waitLimitMs: 5_000,
      },
      { dbPath, resources, pollMs: 10, outerTokens: [outer.token] },
    ).then((lease) => {
      settled = true;
      return lease;
    });

    await waitFor(
      () =>
        readLeaseStoreStatus({ dbPath }).waiting.length === 1
          ? true
          : undefined,
      "fully covered nested request waiting for resources",
    );
    expect(settled).toBe(false);
    const waiting = readLeaseStoreStatus({ dbPath }).waiting[0]!;
    expect(waiting.semaphores).toEqual([]);
    expect(waiting.minimum).toEqual({ cores: 2 });
    expect(waiting.waitingFor).toContainEqual({
      kind: "cores",
      required: 2,
      available: 1,
      reserved: 3,
      total: 4,
    });

    await blocker.release();
    const nested = await nestedPromise;
    expect(nested.nested).toBe(true);
    expect(nested.coveredSemaphores.map((sem) => sem.name)).toEqual(["S"]);
    expect(nested.semaphores).toEqual([]);
    expect(nested.minimum).toEqual({ cores: 2 });
    const held = readLeaseStoreStatus({ dbPath }).holds.find(
      (hold) => hold.id === nested.id,
    );
    expect(held?.minimum).toEqual({ cores: 2 });
    await nested.release();
    await outer.release();

    const coveredOuter = await acquireLease(
      {
        semaphores: [{ name: "S", max: 1, declaredIn: "test.yaml" }],
        minimum: { cores: 2 },
        priority: 0,
        waitLimitMs: 1_000,
      },
      { dbPath, resources, pollMs: 10 },
    );
    const coveredNested = await acquireLease(
      {
        semaphores: [{ name: "S", max: 1, declaredIn: "test.yaml" }],
        minimum: { cores: 2 },
        priority: 0,
        waitLimitMs: 1_000,
      },
      { dbPath, resources, pollMs: 10, outerTokens: [coveredOuter.token] },
    );
    expect(coveredNested.nested).toBe(true);
    expect(coveredNested.minimum).toBeUndefined();
    expect(readLeaseStoreStatus({ dbPath }).holds).toHaveLength(1);
    expect(sumCoresHeld(dbPath)).toBe(2);
    await coveredNested.release();
    await coveredOuter.release();
  });

  it("partially covered nested requests reserve only the minimum beyond the outer lease", async () => {
    const dbPath = makeDbPath();
    const resources = makeSnapshot({ totalCores: 8, freeCores: 5 });
    const outer = await acquireLease(
      {
        semaphores: [{ name: "S", max: 1, declaredIn: "test.yaml" }],
        minimum: { cores: 3 },
        priority: 0,
        waitLimitMs: 1_000,
      },
      { dbPath, resources, pollMs: 10 },
    );

    const covered = await acquireLease(
      {
        semaphores: [
          { name: "S", max: 1, declaredIn: "test.yaml" },
          {
            name: "T",
            max: 1,
            declaredIn: "test.yaml",
            tier: GATE_SEMAPHORE_TIER,
          },
        ],
        minimum: { cores: 3 },
        priority: 0,
        waitLimitMs: 1_000,
      },
      { dbPath, resources, pollMs: 10, outerTokens: [outer.token] },
    );
    expect(covered.nested).toBe(true);
    expect(covered.coveredSemaphores.map((sem) => sem.name)).toEqual(["S"]);
    expect(covered.semaphores.map((sem) => sem.name)).toEqual(["T"]);
    expect(covered.minimum).toBeUndefined();
    expect(sumCoresHeld(dbPath)).toBe(3);
    await covered.release();

    const deficit = await acquireLease(
      {
        semaphores: [
          { name: "S", max: 1, declaredIn: "test.yaml" },
          {
            name: "T",
            max: 1,
            declaredIn: "test.yaml",
            tier: GATE_SEMAPHORE_TIER,
          },
        ],
        minimum: { cores: 5 },
        priority: 0,
        waitLimitMs: 1_000,
      },
      { dbPath, resources, pollMs: 10, outerTokens: [outer.token] },
    );
    expect(deficit.minimum).toEqual({ cores: 2 });
    expect(sumCoresHeld(dbPath)).toBe(5);
    await deficit.release();

    await expect(
      acquireLease(
        {
          semaphores: [
            { name: "S", max: 1, declaredIn: "test.yaml" },
            {
              name: "T",
              max: 1,
              declaredIn: "test.yaml",
              tier: GATE_SEMAPHORE_TIER,
            },
          ],
          minimum: { cores: 6 },
          priority: 0,
          waitLimitMs: 150,
        },
        { dbPath, resources, pollMs: 10, outerTokens: [outer.token] },
      ),
    ).rejects.toThrow(/cores \(need 3, available 2, reserved 3, total 8\)/);
    await outer.release();
  });

  it("joins one same-owner row when only a minimum is left beyond a semaphore-only outer lease", async () => {
    const dbPath = makeDbPath();
    const resources = makeSnapshot();
    const outer = await acquireLease(
      {
        semaphores: [{ name: "S", max: 1, declaredIn: "test.yaml" }],
        priority: 0,
        waitLimitMs: 1_000,
      },
      { dbPath, resources, pollMs: 10 },
    );
    const request = {
      semaphores: [{ name: "S", max: 1, declaredIn: "test.yaml" }],
      minimum: { memoryMb: 384 },
      priority: 0,
      waitLimitMs: 1_000,
    };
    const first = await acquireLease(request, {
      dbPath,
      resources,
      pollMs: 10,
      pid: process.pid,
      joinOwner: true,
      outerTokens: [outer.token],
    });
    const second = await acquireLease(request, {
      dbPath,
      resources,
      pollMs: 10,
      pid: process.pid,
      joinOwner: true,
      outerTokens: [outer.token],
    });
    expect(second.id).toBe(first.id);
    expect(first.minimum).toEqual({ memoryMb: 384 });
    expect(readLeaseStoreStatus({ dbPath }).holds).toHaveLength(2);
    await first.release();
    await second.release();
    await outer.release();
  });

  it("joins one same-owner row for a minimum-only gate", async () => {
    const dbPath = makeDbPath();
    const resources = makeSnapshot();
    const request = {
      semaphores: [],
      minimum: { memoryMb: 384 },
      priority: 0,
      waitLimitMs: 1_000,
    };
    const first = await acquireLease(request, {
      dbPath,
      resources,
      pollMs: 10,
      pid: process.pid,
      joinOwner: true,
    });
    const second = await acquireLease(request, {
      dbPath,
      resources,
      pollMs: 10,
      pid: process.pid,
      joinOwner: true,
    });
    expect(second.id).toBe(first.id);
    expect(readLeaseStoreStatus({ dbPath }).holds).toHaveLength(1);
    await first.release();
    await second.release();
  });
});
