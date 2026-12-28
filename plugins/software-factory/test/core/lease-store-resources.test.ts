import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readMachineCapacity } from "../../src/core/lease-resources.js";
import {
  acquireLease,
  LeaseImpossibleMinimumError,
  LeaseWaitTimeoutError,
  readLeaseStoreStatus,
} from "../../src/core/lease-store.js";
import type { MachineResourceSnapshot } from "../../src/core/lease-store-types.js";
import {
  configFilePaths,
  loadConfigs,
  repoTarget,
} from "../../src/kernel/config.js";
import { repoConfigSchema } from "../../src/kernel/config/repo-schema.js";
import { derive } from "../../src/kernel/derive.js";
import { nonModelFindings } from "../../src/kernel/preflight/non-model.js";
import { resourceMinimumFindings } from "../../src/kernel/preflight/resource-findings.js";
import { statusSchema } from "../../src/kernel/status-schema.js";
import { buildStatus } from "../../src/kernel/status.js";
import type { ConfigBundle } from "../../src/kernel/types.js";
import { waitForCondition } from "../helpers/process.js";

const tempDirs: string[] = [];

function makeTempDir(prefix = "lease-resources-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeDbPath(): string {
  return path.join(makeTempDir(), "leases.sqlite");
}

function makeSnapshot(
  overrides: Partial<MachineResourceSnapshot> = {},
): MachineResourceSnapshot {
  return {
    totalCores: 8,
    totalMemoryMb: 16_384,
    freeCores: 6,
    freeMemoryMb: 10_240,
    freeCpuPercent: 75,
    ...overrides,
  };
}

function makeConfigs(gates: ConfigBundle["repo"]["gates"]): ConfigBundle {
  return {
    repo: {
      baseBranch: "main",
      artifactRoot: ".factory/artifacts",
      setup: [],
      gates,
      semaphores: [],
      requireGates: false,
      gateBaseline: false,
    },
    process: {
      taskTypes: {},
      flows: {},
      boundary: {},
      semaphores: [],
    },
    run: {
      aliases: {},
      harnesses: {},
      limits: { maxParallel: 1 },
      semaphores: [],
    },
  } as unknown as ConfigBundle;
}

const waitForWaiter = (dbPath: string, name?: string, withReason = false) =>
  waitForCondition(
    () =>
      readLeaseStoreStatus({ dbPath }).waiting.some(
        (w) =>
          (name === undefined || w.semaphores.some((s) => s.name === name)) &&
          (!withReason || w.waitingFor?.length === 1),
      ),
    `${name ?? "resource"} waiter queued`,
  );

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("lease store resource reservations and wait status", () => {
  it("counts live lease reservations beside measured load and reports wait reasons in status and timeout", async () => {
    const dbPath = makeDbPath();
    const snapshot = makeSnapshot({
      totalCores: 8,
      freeCores: 5,
      totalMemoryMb: 16_384,
      freeMemoryMb: 4_096,
      freeCpuPercent: 60,
    });

    const holder = await acquireLease(
      {
        semaphores: [{ name: "build", max: 1, declaredIn: "local.yaml" }],
        minimum: { cores: 3, memoryMb: 2_500, cpuPercent: 35 },
        priority: 0,
        waitLimitMs: 1_000,
      },
      { dbPath, pollMs: 10, resources: () => snapshot },
    );

    const waiter = acquireLease(
      {
        semaphores: [{ name: "build", max: 1, declaredIn: "local.yaml" }],
        minimum: { cores: 3, memoryMb: 2_000, cpuPercent: 30 },
        priority: 0,
        waitLimitMs: 2_000,
      },
      { dbPath, pollMs: 10, resources: () => snapshot },
    );

    await waitForWaiter(dbPath);
    const status = readLeaseStoreStatus({ dbPath });
    expect(status.waiting).toHaveLength(1);
    expect(status.waiting[0]?.waitingFor).toEqual([
      { kind: "semaphore", scope: "machine", name: "build", held: 1, limit: 1 },
      { kind: "cores", required: 3, available: 2, reserved: 3, total: 8 },
      {
        kind: "memoryMb",
        required: 2_000,
        available: 1_596,
        reserved: 2_500,
        total: 16_384,
      },
      {
        kind: "cpuPercent",
        required: 30,
        available: 25,
        reserved: 35,
        total: 100,
      },
    ]);

    const doc = buildStatus({
      goal: "test-goal",
      state: derive([], []),
      tasks: [],
      records: [],
      leases: status,
      updatedAt: "2026-12-28T00:00:00.000Z",
    });
    expect(statusSchema.parse(doc).leases?.waiting[0]?.waitingFor).toHaveLength(
      4,
    );

    // Timeout surfaces the wait reason in both message and status snapshot.
    let timedOut: unknown;
    try {
      await acquireLease(
        {
          semaphores: [{ name: "other", max: 2, declaredIn: "local.yaml" }],
          minimum: { cores: 3 },
          priority: 0,
          waitLimitMs: 40,
        },
        { dbPath, pollMs: 10, resources: () => snapshot },
      );
    } catch (err) {
      timedOut = err;
    }
    expect(timedOut).toBeInstanceOf(LeaseWaitTimeoutError);
    const err = timedOut as LeaseWaitTimeoutError;
    expect(err.message).toContain("waiting for: cores");
    expect(
      err.status.waiting.some((w) =>
        w.waitingFor?.some((r) => r.kind === "cores"),
      ),
    ).toBe(true);

    await holder.release();
    const granted = await waiter;
    expect(readLeaseStoreStatus({ dbPath }).waiting).toHaveLength(0);
    await granted.release();
  });

  it("prevents small resource requests from starving a large blocked one while letting disjoint work proceed", async () => {
    const dbPath = makeDbPath();
    const snapshot = makeSnapshot({
      totalCores: 8,
      freeCores: 5,
      totalMemoryMb: 16_384,
      freeMemoryMb: 16_384,
      freeCpuPercent: 100,
    });
    const order: string[] = [];

    const blocker = await acquireLease(
      {
        semaphores: [{ name: "h", max: 1, declaredIn: "local.yaml" }],
        minimum: { cores: 3 },
        priority: 0,
        waitLimitMs: 1_000,
      },
      { dbPath, pollMs: 10, skipLimit: 2, resources: () => snapshot },
    );

    const large = acquireLease(
      {
        semaphores: [{ name: "big", max: 1, declaredIn: "local.yaml" }],
        minimum: { cores: 4 },
        priority: 5,
        waitLimitMs: 5_000,
      },
      { dbPath, pollMs: 10, skipLimit: 2, resources: () => snapshot },
    ).then(async (lease) => {
      order.push("large");
      await lease.release();
    });
    await waitForWaiter(dbPath, "big");

    const s1 = await acquireLease(
      {
        semaphores: [{ name: "s1", max: 1, declaredIn: "local.yaml" }],
        minimum: { cores: 1 },
        priority: 5,
        waitLimitMs: 1_000,
      },
      { dbPath, pollMs: 10, skipLimit: 2, resources: () => snapshot },
    );
    order.push("s1");
    await s1.release();

    const s2 = await acquireLease(
      {
        semaphores: [{ name: "s2", max: 1, declaredIn: "local.yaml" }],
        minimum: { cores: 1 },
        priority: 5,
        waitLimitMs: 1_000,
      },
      { dbPath, pollMs: 10, skipLimit: 2, resources: () => snapshot },
    );
    order.push("s2");
    await s2.release();

    let s3Granted = false;
    const s3 = acquireLease(
      {
        semaphores: [{ name: "s3", max: 1, declaredIn: "local.yaml" }],
        minimum: { cores: 2 },
        priority: 1,
        waitLimitMs: 5_000,
      },
      { dbPath, pollMs: 10, skipLimit: 2, resources: () => snapshot },
    ).then(async (lease) => {
      s3Granted = true;
      order.push("s3");
      await lease.release();
    });

    // A memory-only request does not touch the starved cores reservation.
    const disjoint = await acquireLease(
      {
        semaphores: [{ name: "mem", max: 1, declaredIn: "local.yaml" }],
        minimum: { memoryMb: 256 },
        priority: 9,
        waitLimitMs: 1_000,
      },
      { dbPath, pollMs: 10, skipLimit: 2, resources: () => snapshot },
    );
    order.push("disjoint");
    await disjoint.release();

    await waitForWaiter(dbPath, "s3", true);
    expect(s3Granted).toBe(false);
    const waiting = readLeaseStoreStatus({ dbPath }).waiting;
    const s3Wait = waiting.find((w) => w.semaphores[0]?.name === "s3");
    expect(s3Wait?.waitingFor).toEqual([
      {
        kind: "cores",
        required: 2,
        available: 2,
        reserved: 3,
        total: 8,
        reservedByStarved: true,
      },
    ]);

    await blocker.release();
    await Promise.all([large, s3]);
    expect(order).toEqual(["s1", "s2", "disjoint", "large", "s3"]);
  });

  it("rejects impossible minimums immediately without enqueueing a waiter", async () => {
    const dbPath = makeDbPath();
    const snapshot = makeSnapshot({ totalCores: 4, totalMemoryMb: 4_096 });

    await expect(
      acquireLease(
        {
          semaphores: [{ name: "a", max: 1, declaredIn: "local.yaml" }],
          minimum: { cores: 8, memoryMb: 8_192 },
          priority: 0,
          waitLimitMs: 60_000,
        },
        { dbPath, resources: () => snapshot },
      ),
    ).rejects.toBeInstanceOf(LeaseImpossibleMinimumError);

    expect(fs.existsSync(dbPath)).toBe(false);
  });

  it("migrates legacy lease databases lacking the waiting_for column", async () => {
    const dbPath = makeDbPath();
    const legacy = new Database(dbPath, { create: true });
    legacy.exec(`
      CREATE TABLE leases (
        id INTEGER PRIMARY KEY AUTOINCREMENT, owner_pid INTEGER NOT NULL,
        owner_start_time TEXT, owner_boot_id TEXT, priority INTEGER NOT NULL,
        enqueued_at INTEGER NOT NULL, granted_at INTEGER,
        state TEXT NOT NULL CHECK (state IN ('waiting', 'held')),
        wait_limit_ms INTEGER NOT NULL, min_cores REAL, min_memory_mb REAL,
        min_cpu_percent REAL, skip_count INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE lease_semaphores (
        lease_id INTEGER NOT NULL REFERENCES leases(id) ON DELETE CASCADE,
        scope TEXT NOT NULL, name TEXT NOT NULL,
        max INTEGER NOT NULL CHECK (max >= 1), declared_in TEXT NOT NULL,
        PRIMARY KEY (lease_id, scope, name)
      );
    `);
    legacy.close();

    // Status reads must tolerate the legacy schema without migrating it.
    const beforeMigration = readLeaseStoreStatus({ dbPath });
    expect(beforeMigration.holds).toEqual([]);
    expect(beforeMigration.waiting).toEqual([]);

    await using lease = await acquireLease(
      {
        semaphores: [{ name: "mig", max: 1, declaredIn: "local.yaml" }],
        minimum: { cores: 1 },
        priority: 0,
        waitLimitMs: 500,
      },
      { dbPath, resources: () => makeSnapshot() },
    );
    expect(readLeaseStoreStatus({ dbPath }).holds).toHaveLength(1);
    await lease.release();
  });
});

describe("gate resource minimum schema and pre-flight", () => {
  it("accepts valid gate minimums and rejects invalid ones", () => {
    const valid = repoConfigSchema.parse({
      gates: [
        {
          id: "test",
          command: "bun test",
          minimum: { cores: 2, memoryMb: 512, cpuPercent: 25 },
        },
      ],
    });
    expect(valid.gates[0]?.minimum).toEqual({
      cores: 2,
      memoryMb: 512,
      cpuPercent: 25,
    });

    expect(() =>
      repoConfigSchema.parse({
        gates: [{ id: "bad", command: "true", minimum: { cores: -1 } }],
      }),
    ).toThrow();
    expect(() =>
      repoConfigSchema.parse({
        gates: [{ id: "bad", command: "true", minimum: { cpuPercent: 101 } }],
      }),
    ).toThrow();
    expect(() =>
      repoConfigSchema.parse({
        gates: [{ id: "bad", command: "true", minimum: { gpu: 1 } }],
      }),
    ).toThrow();
  });

  it("reports gate minimums this machine can never meet in pre-flight", async () => {
    const repoFile = "/repo/.factory/repo.yaml";
    const capacity = { totalCores: 4, totalMemoryMb: 8_192 };
    const configs = makeConfigs([
      {
        id: "ok",
        command: "true",
        minimum: { cores: 4, memoryMb: 8_192, cpuPercent: 100 },
      },
      {
        id: "too-big",
        command: "true",
        minimum: { cores: 8, memoryMb: 16_384 },
      },
    ]);

    const findings = await resourceMinimumFindings(configs, repoFile, {
      capacity,
    });
    expect(findings).toHaveLength(2);
    expect(findings.map((f) => f.key)).toEqual([
      "gates.too-big.minimum.cores",
      "gates.too-big.minimum.memoryMb",
    ]);
    expect(findings.every((f) => f.scope === undefined)).toBe(true);

    // Non-model pre-flight integrates the check against the real host capacity.
    const host = readMachineCapacity();
    const root = makeTempDir("preflight-min-");
    fs.mkdirSync(path.join(root, ".factory"), { recursive: true });
    fs.writeFileSync(
      path.join(root, ".factory", "repo.yaml"),
      [
        "baseBranch: main",
        "gates:",
        "  - id: huge",
        '    command: "true"',
        "    minimum:",
        `      cores: ${host.totalCores + 1}`,
        `      memoryMb: ${host.totalMemoryMb + 1_024}`,
        "",
      ].join("\n"),
      "utf8",
    );
    const target = repoTarget(root);
    const files = configFilePaths(target);
    const hostConfigs = loadConfigs(target);
    const result = await nonModelFindings({ configs: hostConfigs, files });
    const resourceFindings = result.findings.filter((f) =>
      f.key.startsWith("gates.huge.minimum."),
    );
    expect(resourceFindings).toHaveLength(2);
    expect(resourceFindings.every((f) => f.scope === undefined)).toBe(true);
  });

  it("reports gate minimums above current availability as warnings", async () => {
    const repoFile = "/repo/.factory/repo.yaml";
    const snapshot = makeSnapshot({
      totalCores: 8,
      totalMemoryMb: 16_384,
      freeCores: 4,
      freeMemoryMb: 8_192,
      freeCpuPercent: 50,
    });
    const reserved = { cores: 2, memoryMb: 4_096, cpuPercent: 20 };
    const configs = makeConfigs([
      {
        id: "fits",
        command: "true",
        minimum: { cores: 2, memoryMb: 4_096, cpuPercent: 30 },
      },
      {
        id: "busy",
        command: "true",
        minimum: { cores: 4, memoryMb: 6_144, cpuPercent: 40 },
      },
      {
        id: "impossible",
        command: "true",
        minimum: { cores: 10, memoryMb: 32_768 },
      },
    ]);

    const findings = await resourceMinimumFindings(configs, repoFile, {
      snapshot,
      reserved,
    });
    expect(
      findings
        .filter((finding) => finding.scope === "warning")
        .map((finding) => finding.key)
        .sort(),
    ).toEqual([
      "gates.busy.minimum.cores",
      "gates.busy.minimum.cpuPercent",
      "gates.busy.minimum.memoryMb",
    ]);
    expect(
      findings
        .filter((finding) => finding.scope === undefined)
        .map((finding) => finding.key)
        .sort(),
    ).toEqual([
      "gates.impossible.minimum.cores",
      "gates.impossible.minimum.memoryMb",
    ]);
  });
});
