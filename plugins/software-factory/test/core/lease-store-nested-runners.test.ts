import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { removeTreeSync } from "../../src/core/fs-retry.js";
import {
  acquireLease,
  readLeaseStoreStatus,
  repoLeaseScope,
} from "../../src/core/lease-store.js";
import type { LeaseOsProbes } from "../../src/core/lease-store-types.js";
import { semaphoreLimits } from "../../src/kernel/semaphores.js";
import { runDeclaredGate } from "../../src/kernel/gates.js";
import {
  readLine,
  spawnBun,
  waitFor,
  withLeaseDb,
} from "../helpers/lease-process.js";

const STORE_MODULE = path.resolve(
  import.meta.dir,
  "../../src/core/lease-store.ts",
);
const DB_MODULE = path.resolve(
  import.meta.dir,
  "../../src/core/lease-store-db.ts",
);
const RUNNER = path.resolve(import.meta.dir, "../../scripts/run-tests.ts");
const GATES_TS = path.resolve(import.meta.dir, "../../scripts/gates.ts");

const tempDirs: string[] = [];
const spawned: ReturnType<typeof Bun.spawn>[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeTestsGateRepo(dir: string): void {
  fs.mkdirSync(path.join(dir, ".factory"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, ".factory", "repo.yaml"),
    [
      "baseBranch: main",
      "gates:",
      "  - id: tests",
      "    command: bun test",
      "    semaphores: [tests-gate]",
      "semaphores:",
      "  - name: tests-gate",
      "    max: 1",
      "",
    ].join("\n"),
  );
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

function createLegacyDatabase(dbPath: string): void {
  const raw = new Database(dbPath, { create: true });
  raw.exec(`
    CREATE TABLE leases (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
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
      skip_count INTEGER NOT NULL DEFAULT 0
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
  raw.close();
}

function leaseColumnCount(dbPath: string): number {
  const raw = new Database(dbPath, { readonly: true });
  try {
    return (
      raw
        .query<{ count: number }, []>(
          "SELECT COUNT(*) AS count FROM pragma_table_info('leases')",
        )
        .get()?.count ?? 0
    );
  } finally {
    raw.close();
  }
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

describe("legacy lease migration and foreign PID namespaces", () => {
  it("migrates legacy lease tables without nesting columns and preserves foreign PID-namespace holds", async () => {
    const dir = makeTempDir("lease-legacy-");
    const dbPath = path.join(dir, "legacy.sqlite");
    createLegacyDatabase(dbPath);

    const hostProbes: LeaseOsProbes = {
      isProcessAlive: (pid) => pid === 100,
      processStartTime: (pid) => (pid === 100 ? "s-100" : "s-200"),
      bootId: () => "boot-1",
      pidNamespace: () => "pid:[host]",
    };
    const outer = await acquireLease(
      {
        semaphores: [{ name: "ns-sem", max: 1, declaredIn: "host.yaml" }],
        priority: 0,
        waitLimitMs: 1_000,
      },
      { dbPath, os: hostProbes, pid: 100 },
    );

    const containerProbes: LeaseOsProbes = {
      isProcessAlive: () => false,
      processStartTime: () => undefined,
      bootId: () => "boot-1",
      pidNamespace: () => "pid:[container]",
    };
    // Foreign PID namespace cannot prove host pid 100 dead, so it is preserved.
    expect(
      readLeaseStoreStatus({ dbPath, os: containerProbes }).holds,
    ).toHaveLength(1);
    const nested = await acquireLease(
      {
        semaphores: [{ name: "ns-sem", max: 1, declaredIn: "inner.yaml" }],
        priority: 0,
        waitLimitMs: 500,
      },
      { dbPath, os: containerProbes, pid: 2, outerTokens: [outer.token] },
    );
    expect(nested.nested).toBe(true);
    expect(readLeaseStoreStatus({ dbPath, os: hostProbes }).holds).toHaveLength(
      1,
    );
    await nested.release();
    await outer.release();
  });

  it("reads status from a legacy database without migrating its schema", () => {
    const dir = makeTempDir("lease-legacy-status-");
    const dbPath = path.join(dir, "legacy.sqlite");
    createLegacyDatabase(dbPath);
    const raw = new Database(dbPath);
    raw
      .query(
        `INSERT INTO leases
           (owner_pid, owner_start_time, owner_boot_id, priority, enqueued_at,
            granted_at, state, wait_limit_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(1234, "s-1234", "boot-1", 0, 9000, 9000, "held", 5000);
    raw
      .query(
        `INSERT INTO lease_semaphores
           (lease_id, scope, name, max, declared_in)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(1, "machine", "gate", 1, "legacy.yaml");
    raw.close();

    const probes: LeaseOsProbes = {
      isProcessAlive: (pid) => pid === 1234,
      processStartTime: (pid) => (pid === 1234 ? "s-1234" : undefined),
      bootId: () => "boot-1",
      pidNamespace: () => "pid:[host]",
    };
    const status = readLeaseStoreStatus({
      dbPath,
      os: probes,
      now: () => 10_000,
    });
    expect(status.holds).toHaveLength(1);
    expect(status.holds[0]).toMatchObject({
      id: 1,
      ownerPid: 1234,
      priority: 0,
      enqueuedAt: 9000,
      grantedAt: 9000,
      waitMs: 0,
      runMs: 1000,
      semaphores: [
        { scope: "machine", name: "gate", max: 1, declaredIn: "legacy.yaml" },
      ],
    });
    expect(status.conflicts).toEqual([]);
    expect(leaseColumnCount(dbPath)).toBe(13);
  });

  it("opens a legacy database concurrently", async () => {
    const dir = makeTempDir("lease-legacy-concurrent-");
    const dbPath = path.join(dir, "legacy.sqlite");
    createLegacyDatabase(dbPath);
    expect(leaseColumnCount(dbPath)).toBe(13);
    const readyDir = path.join(dir, "ready");
    fs.mkdirSync(readyDir);
    const startPath = path.join(dir, "start");
    const workerCount = 12;
    const script = `
      import fs from "node:fs";
      import { openLeaseDatabase } from ${JSON.stringify(DB_MODULE)};
      fs.writeFileSync(${JSON.stringify(readyDir)} + "/" + process.pid, "");
      while (!fs.existsSync(${JSON.stringify(startPath)})) await Bun.sleep(1);
      const db = openLeaseDatabase(${JSON.stringify(dbPath)});
      const columns = new Set(
        db.query("PRAGMA table_info(leases)").all().map((row) => row.name),
      );
      db.close();
      if (
        ![
          "token",
          "pid_ns",
          "inheritable",
          "waiting_for",
          "heartbeat_at",
          "expires_at",
        ].every((name) => columns.has(name))
      ) {
        process.exit(3);
      }
    `;
    const children = Array.from({ length: workerCount }, () =>
      spawnBun(script, spawned),
    );
    await waitFor(
      () =>
        fs.readdirSync(readyDir).length === workerCount ? true : undefined,
      "legacy migration workers ready",
      10_000,
    );
    fs.writeFileSync(startPath, "");
    const results = await Promise.all(
      children.map(async (child) => {
        const [stdout, stderr, code] = await Promise.all([
          new Response(child.stdout as ReadableStream<Uint8Array>).text(),
          new Response(child.stderr as ReadableStream<Uint8Array>).text(),
          child.exited,
        ]);
        return { stdout, stderr, code };
      }),
    );
    for (const result of results) {
      expect(result.stderr).toBe("");
      expect(result.code).toBe(0);
    }
    expect(leaseColumnCount(dbPath)).toBe(19);
    expect(readLeaseStoreStatus({ dbPath }).holds).toEqual([]);
  });
});

describe("standalone test runner and gates.ts lease ownership", () => {
  it("run-tests.ts exits 126 when another process holds tests-gate (max 1)", async () => {
    const dir = makeTempDir("runner-lease-");
    const dbPath = path.join(dir, "leases.sqlite");
    writeTestsGateRepo(dir);
    fs.writeFileSync(
      path.join(dir, "green.test.ts"),
      `import { expect, it } from "bun:test"; it("ok", () => expect(true).toBe(true));\n`,
    );

    const holderScript = `
      import { acquireLease, repoLeaseScope } from ${JSON.stringify(STORE_MODULE)};
      const lease = await acquireLease(
        { semaphores: [{ name: "tests-gate", max: 1, declaredIn: ".factory/repo.yaml", scope: repoLeaseScope(${JSON.stringify(dir)}) }], priority: 0, waitLimitMs: 5000 },
        { dbPath: ${JSON.stringify(dbPath)}, pollMs: 10 },
      );
      console.log("HELD:" + lease.id);
      setInterval(() => {}, 60_000);
    `;
    const holder = spawnBun(holderScript, spawned);
    await readLine(holder.stdout as ReadableStream<Uint8Array>, "HELD:");

    const result = spawnSync(process.execPath, [RUNNER, "green.test.ts"], {
      cwd: dir,
      encoding: "utf8",
      env: {
        ...process.env,
        FACTORY_LEASE_DB: dbPath,
        FACTORY_TESTS_GATE_WAIT_SEC: "0.3",
        FACTORY_LEASE_TOKEN: "",
        FACTORY_LEASE_FILE: "",
      },
    });
    expect(result.status).toBe(126);
    expect(result.stderr).toContain("tests gate: lease wait exceeded:");
  });

  it("run-tests.ts runs under an outer tests-gate lease (max 1) without waiting", async () => {
    const dir = makeTempDir("runner-nested-");
    const dbPath = path.join(dir, "leases.sqlite");
    writeTestsGateRepo(dir);
    fs.writeFileSync(
      path.join(dir, "green.test.ts"),
      `import { expect, it } from "bun:test"; it("ok", () => expect(true).toBe(true));\n`,
    );
    const sems = semaphoreLimits([{ name: "tests-gate", max: 1 }]);

    const { res } = await withLeaseDb(dbPath, () =>
      runDeclaredGate(
        dir,
        {
          id: "tests-nested",
          command: `${shellQuote(process.execPath)} ${shellQuote(RUNNER)} green.test.ts`,
          semaphores: ["tests-gate"],
          timeoutSec: 30,
        },
        sems,
        undefined,
        {
          FACTORY_TESTS_GATE_WAIT_SEC: "2",
        },
        undefined,
        undefined,
        { scope: repoLeaseScope(dir) },
      ),
    );
    expect(res.code).toBe(0);
    expect(readLeaseStoreStatus({ dbPath }).holds).toHaveLength(0);
  });

  it("gates.ts exits 126 when another process holds tests-gate (max 1)", async () => {
    const dir = makeTempDir("gates-lease-");
    const dbPath = path.join(dir, "leases.sqlite");
    const pkgDir = path.join(dir, "pkg");
    writeTestsGateRepo(dir);
    fs.mkdirSync(pkgDir, { recursive: true });
    fs.writeFileSync(
      path.join(pkgDir, "package.json"),
      JSON.stringify({
        name: "tiny",
        scripts: { typecheck: "true", "test:gate": "true" },
      }),
    );

    const holderScript = `
      import { acquireLease, repoLeaseScope } from ${JSON.stringify(STORE_MODULE)};
      const lease = await acquireLease(
        { semaphores: [{ name: "tests-gate", max: 1, declaredIn: ".factory/repo.yaml", scope: repoLeaseScope(${JSON.stringify(dir)}) }], priority: 0, waitLimitMs: 5000 },
        { dbPath: ${JSON.stringify(dbPath)}, pollMs: 10 },
      );
      console.log("HELD:" + lease.id);
      setInterval(() => {}, 60_000);
    `;
    const holder = spawnBun(holderScript, spawned);
    await readLine(holder.stdout as ReadableStream<Uint8Array>, "HELD:");

    const result = spawnSync(process.execPath, [GATES_TS, pkgDir, "tests"], {
      cwd: dir,
      encoding: "utf8",
      env: {
        ...process.env,
        FACTORY_LEASE_DB: dbPath,
        FACTORY_TESTS_GATE_WAIT_SEC: "0.3",
        FACTORY_LEASE_TOKEN: "",
        FACTORY_LEASE_FILE: "",
      },
    });
    expect(result.status).toBe(126);
    expect(result.stderr).toContain("gates: lease wait exceeded:");
  });

  it("gates.ts typecheck takes no tests-gate lease while a holder is live", async () => {
    const dir = makeTempDir("gates-typecheck-");
    const dbPath = path.join(dir, "leases.sqlite");
    const pkgDir = path.join(dir, "pkg");
    writeTestsGateRepo(dir);
    fs.mkdirSync(pkgDir, { recursive: true });
    fs.writeFileSync(
      path.join(pkgDir, "package.json"),
      JSON.stringify({ name: "tiny", scripts: { typecheck: "true" } }),
    );

    const holderScript = `
      import { acquireLease, repoLeaseScope } from ${JSON.stringify(STORE_MODULE)};
      const lease = await acquireLease(
        { semaphores: [{ name: "tests-gate", max: 1, declaredIn: ".factory/repo.yaml", scope: repoLeaseScope(${JSON.stringify(dir)}) }], priority: 0, waitLimitMs: 5000 },
        { dbPath: ${JSON.stringify(dbPath)}, pollMs: 10 },
      );
      console.log("HELD:" + lease.id);
      setInterval(() => {}, 60_000);
    `;
    const holder = spawnBun(holderScript, spawned);
    await readLine(holder.stdout as ReadableStream<Uint8Array>, "HELD:");

    const result = spawnSync(
      process.execPath,
      [GATES_TS, pkgDir, "typecheck"],
      {
        cwd: dir,
        encoding: "utf8",
        env: {
          ...process.env,
          FACTORY_LEASE_DB: dbPath,
          FACTORY_TESTS_GATE_WAIT_SEC: "0.3",
          FACTORY_LEASE_TOKEN: "",
          FACTORY_LEASE_FILE: "",
        },
      },
    );
    expect(result.status).toBe(0);
    expect(result.stderr).not.toContain("lease wait exceeded");
  });

  it("gates.ts runs under an outer tests-gate lease (max 1) without waiting", async () => {
    const dir = makeTempDir("gates-nested-");
    const dbPath = path.join(dir, "leases.sqlite");
    writeTestsGateRepo(dir);
    const pkgDir = path.join(dir, "pkg");
    fs.mkdirSync(pkgDir, { recursive: true });
    fs.writeFileSync(
      path.join(pkgDir, "package.json"),
      JSON.stringify({ name: "tiny", scripts: { typecheck: "true" } }),
    );
    const lockResult = spawnSync(process.execPath, ["install"], {
      cwd: pkgDir,
      encoding: "utf8",
    });
    expect(lockResult.status).toBe(0);
    const sems = semaphoreLimits([{ name: "tests-gate", max: 1 }]);

    const { res } = await withLeaseDb(dbPath, () =>
      runDeclaredGate(
        dir,
        {
          id: "gates-nested",
          command: `${shellQuote(process.execPath)} ${shellQuote(GATES_TS)} ${shellQuote(pkgDir)} typecheck`,
          semaphores: ["tests-gate"],
          timeoutSec: 30,
        },
        sems,
        undefined,
        {
          FACTORY_TESTS_GATE_WAIT_SEC: "0.5",
        },
        undefined,
        undefined,
        { scope: repoLeaseScope(dir) },
      ),
    );
    expect(res.code).toBe(0);
    expect(res.stderr).not.toContain("lease wait exceeded");
    expect(readLeaseStoreStatus({ dbPath }).holds).toHaveLength(0);
  });
});
