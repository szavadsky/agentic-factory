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
import { openLeaseDatabase } from "../../src/core/lease-store-db.js";
import { hostOs } from "../../src/core/os/index.js";
import { collectStatus } from "../../src/kernel/status.js";
import { statusSchema } from "../../src/kernel/status-schema.js";
import { createFolderStore } from "../../src/kernel/store/folder.js";
import { readLine, spawnBun, waitFor } from "../helpers/lease-process.js";

const STORE_MODULE = path.resolve(
  import.meta.dir,
  "../../src/core/lease-store.ts",
);

const tempDirs: string[] = [];
const spawned: ReturnType<typeof Bun.spawn>[] = [];

function makeTempDir(prefix = "lease-proc-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeLegacyLeaseSchema(dbPath: string): void {
  const db = new Database(dbPath);
  try {
    db.exec(`
      CREATE TABLE leases (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        owner_pid INTEGER NOT NULL,
        owner_start_time TEXT,
        owner_boot_id TEXT,
        priority INTEGER NOT NULL,
        min_cores REAL,
        min_memory_mb REAL,
        min_cpu_percent REAL,
        enqueued_at INTEGER NOT NULL,
        granted_at INTEGER,
        state TEXT NOT NULL CHECK (state IN ('waiting', 'held')),
        wait_limit_ms INTEGER NOT NULL,
        skip_count INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE lease_semaphores (
        lease_id INTEGER NOT NULL REFERENCES leases(id) ON DELETE CASCADE,
        scope TEXT NOT NULL,
        name TEXT NOT NULL,
        max INTEGER NOT NULL CHECK (max > 0),
        declared_in TEXT NOT NULL
      );
    `);
  } finally {
    db.close();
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

describe("lease store with real processes", () => {
  it("frees permits when a holding process is killed", async () => {
    const dbPath = path.join(makeTempDir(), "leases.sqlite");
    const holderScript = `
      import { acquireLease } from ${JSON.stringify(STORE_MODULE)};
      await acquireLease(
        { semaphores: [{ name: "kill-test", max: 1, declaredIn: "holder.yaml" }], priority: 0, waitLimitMs: 5000 },
        { dbPath: ${JSON.stringify(dbPath)}, pollMs: 10 },
      );
      console.log("HELD:" + process.pid);
      setInterval(() => {}, 60_000);
    `;
    const holder = spawnBun(holderScript, spawned);
    const heldLine = await readLine(
      holder.stdout as ReadableStream<Uint8Array>,
      "HELD:",
    );
    const holderPid = Number(heldLine.slice("HELD:".length));

    let waiterAcquired = false;
    const waiterPromise = acquireLease(
      {
        semaphores: [{ name: "kill-test", max: 1, declaredIn: "waiter.yaml" }],
        priority: 0,
        waitLimitMs: 10_000,
      },
      { dbPath, pollMs: 10 },
    ).then((lease) => {
      waiterAcquired = true;
      return lease;
    });

    await waitFor(
      () =>
        readLeaseStoreStatus({ dbPath }).waiting.length === 1
          ? true
          : undefined,
      "waiter queued behind live holder",
    );
    expect(waiterAcquired).toBe(false);
    expect(hostOs().isProcessAlive(holderPid)).toBe(true);

    holder.kill("SIGKILL");
    await holder.exited;

    const waiterLease = await waiterPromise;
    expect(waiterAcquired).toBe(true);
    const status = readLeaseStoreStatus({ dbPath });
    expect(status.holds.some((h) => h.ownerPid === holderPid)).toBe(false);
    expect(status.holds.map((h) => h.id)).toEqual([waiterLease.id]);
    await waiterLease.release();
  });

  it("does not keep permits when a process id is reused with a different start time", async () => {
    const dbPath = path.join(makeTempDir(), "leases.sqlite");
    const sleeper = spawnBun(
      "console.log('READY'); setInterval(() => {}, 60_000);",
      spawned,
    );
    await readLine(sleeper.stdout as ReadableStream<Uint8Array>, "READY");

    const liveStart = hostOs().processStartTime(sleeper.pid);
    expect(liveStart).toBeDefined();
    const staleStart = `${liveStart}-previous-incarnation`;

    // Initialize schema with a real acquire/release, then seed a stale row carrying sleeper's live PID.
    const seed = await acquireLease(
      {
        semaphores: [{ name: "reuse", max: 1, declaredIn: "seed.yaml" }],
        priority: 0,
        waitLimitMs: 1_000,
      },
      { dbPath },
    );
    await seed.release();

    const db = new Database(dbPath);
    try {
      const bootId = hostOs().bootId() ?? null;
      const inserted = db
        .query<{ id: number }, [number, string, string | null, number, number]>(
          `INSERT INTO leases (owner_pid, owner_start_time, owner_boot_id, priority, enqueued_at, granted_at, state, wait_limit_ms)
           VALUES (?, ?, ?, 0, ?, ?, 'held', 1000)
           RETURNING id`,
        )
        .get(sleeper.pid, staleStart, bootId, Date.now(), Date.now());
      db.query(
        `INSERT INTO lease_semaphores (lease_id, scope, name, max, declared_in)
         VALUES (?, 'machine', 'reuse', 1, 'old.yaml')`,
      ).run(inserted!.id);
    } finally {
      db.close();
    }

    // Real third process acquires using real hostOs(): sleeper.pid is alive, but its start time differs.
    const acquirerScript = `
      import { acquireLease } from ${JSON.stringify(STORE_MODULE)};
      await using lease = await acquireLease(
        { semaphores: [{ name: "reuse", max: 1, declaredIn: "new.yaml" }], priority: 0, waitLimitMs: 5000 },
        { dbPath: ${JSON.stringify(dbPath)}, pollMs: 10 },
      );
      console.log("ACQUIRED:" + lease.id);
    `;
    expect(hostOs().isProcessAlive(sleeper.pid)).toBe(true);
    const acquirer = spawnBun(acquirerScript, spawned);
    await readLine(acquirer.stdout as ReadableStream<Uint8Array>, "ACQUIRED:");
    expect(await acquirer.exited).toBe(0);
    expect(hostOs().isProcessAlive(sleeper.pid)).toBe(true);
    expect(readLeaseStoreStatus({ dbPath }).holds).toHaveLength(0);
  });

  it("lets two real processes requesting overlapping sets both finish without deadlock", async () => {
    const dbPath = path.join(makeTempDir(), "leases.sqlite");
    const makeWorker = (names: string[]) => `
      import { acquireLease } from ${JSON.stringify(STORE_MODULE)};
      await using lease = await acquireLease(
        {
          semaphores: ${JSON.stringify(names.map((name) => ({ name, max: 1, declaredIn: "overlap.yaml" })))},
          priority: 1,
          waitLimitMs: 10000,
        },
        { dbPath: ${JSON.stringify(dbPath)}, pollMs: 10 },
      );
      await new Promise((resolve) => setTimeout(resolve, 60));
      console.log("DONE:" + lease.id);
    `;
    const p1 = spawnBun(makeWorker(["alpha", "beta"]), spawned);
    const p2 = spawnBun(makeWorker(["beta", "gamma"]), spawned);
    const p3 = spawnBun(makeWorker(["gamma", "alpha"]), spawned);

    const [c1, c2, c3] = await Promise.all([p1.exited, p2.exited, p3.exited]);
    expect([c1, c2, c3]).toEqual([0, 0, 0]);
    expect(readLeaseStoreStatus({ dbPath }).holds).toHaveLength(0);
    expect(readLeaseStoreStatus({ dbPath }).waiting).toHaveLength(0);
  });

  it("prevents processes declaring 1 and 2 from holding together while status names both config files", async () => {
    const root = makeTempDir("lease-conflict-");
    const dbPath = path.join(root, "leases.sqlite");
    const eventsPath = path.join(root, "events.jsonl");
    const goalDir = path.join(root, "goal");
    const recordsDir = path.join(root, "records");
    fs.mkdirSync(goalDir, { recursive: true });
    fs.mkdirSync(recordsDir, { recursive: true });

    const cfgTwo = path.join(root, "local-two.yaml");
    const cfgOne = path.join(root, "repo-one.yaml");

    const workerScript = (label: string, max: number, declaredIn: string) => `
      import fs from "node:fs";
      import { acquireLease } from ${JSON.stringify(STORE_MODULE)};
      const record = (event: string) =>
        fs.appendFileSync(${JSON.stringify(eventsPath)}, JSON.stringify({ label: ${JSON.stringify(label)}, event, at: Date.now() }) + "\\n");
      await using lease = await acquireLease(
        {
          semaphores: [{ name: "shared", max: ${max}, declaredIn: ${JSON.stringify(declaredIn)} }],
          priority: 1,
          waitLimitMs: 10000,
        },
        { dbPath: ${JSON.stringify(dbPath)}, pollMs: 10 },
      );
      record("acquire");
      console.log("HELD:" + ${JSON.stringify(label)});
      await new Promise<void>((resolve) => {
        process.stdin.once("data", () => {
          process.stdin.pause();
          resolve();
        });
        process.stdin.resume();
      });
      record("release");
    `;

    const pTwo = spawnBun(workerScript("two", 2, cfgTwo), spawned);
    await readLine(pTwo.stdout as ReadableStream<Uint8Array>, "HELD:two");

    const pOne = spawnBun(workerScript("one", 1, cfgOne), spawned);
    const prevLeaseEnv = process.env.FACTORY_LEASE_DB;
    process.env.FACTORY_LEASE_DB = dbPath;
    try {
      const conflictStatus = await waitFor(() => {
        const s = readLeaseStoreStatus({ dbPath });
        return s.waiting.length === 1 && s.conflicts.length === 1
          ? s
          : undefined;
      }, "conflict with both declarations");

      expect(conflictStatus.holds).toHaveLength(1);
      expect(conflictStatus.conflicts[0]).toEqual({
        scope: "machine",
        name: "shared",
        effectiveMax: 1,
        declarations: [
          { max: 1, declaredIn: cfgOne },
          { max: 2, declaredIn: cfgTwo },
        ],
      });

      const store = createFolderStore(
        goalDir,
        undefined,
        {},
        undefined,
        recordsDir,
      );
      await store.ensureLayout();
      const snapshot = await collectStatus({ store, flows: {} });
      const parsed = statusSchema.parse(snapshot);
      expect(
        parsed.leases?.conflicts[0]?.declarations.map((d) => d.declaredIn),
      ).toEqual([cfgOne, cfgTwo]);
    } finally {
      if (prevLeaseEnv === undefined) delete process.env.FACTORY_LEASE_DB;
      else process.env.FACTORY_LEASE_DB = prevLeaseEnv;
    }

    (pTwo.stdin as Bun.FileSink).write("go\n");
    (pTwo.stdin as Bun.FileSink).end();
    await readLine(pOne.stdout as ReadableStream<Uint8Array>, "HELD:one");
    (pOne.stdin as Bun.FileSink).write("go\n");
    (pOne.stdin as Bun.FileSink).end();

    expect(await pTwo.exited).toBe(0);
    expect(await pOne.exited).toBe(0);

    const events = fs
      .readFileSync(eventsPath, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { label: string; event: string });
    expect(events.map((e) => `${e.label}:${e.event}`)).toEqual([
      "two:acquire",
      "two:release",
      "one:acquire",
      "one:release",
    ]);
  });

  it("opens a legacy lease database concurrently from multiple processes", async () => {
    const dbModule = path.resolve(
      import.meta.dir,
      "../../src/core/lease-store-db.ts",
    );
    const workerScript = (dbPath: string, startAt: number) => `
      import { openLeaseDatabase } from ${JSON.stringify(dbModule)};
      while (Date.now() < ${startAt}) {}
      try {
        const db = openLeaseDatabase(${JSON.stringify(dbPath)});
        try {
          const columns = db.query("PRAGMA table_info(leases)").all();
          if (!columns.some((column) => column.name === "waiting_for")) {
            throw new Error("missing waiting_for column");
          }
        } finally {
          db.close();
        }
        console.log("OPENED:true");
      } catch (error) {
        console.error(error instanceof Error ? error.stack ?? error.message : String(error));
        process.exit(1);
      }
    `;

    for (let round = 0; round < 4; round++) {
      const dbPath = path.join(makeTempDir(), "leases.sqlite");
      writeLegacyLeaseSchema(dbPath);
      const startAt = Date.now() + 400;
      const workers = Array.from({ length: 8 }, () =>
        spawnBun(workerScript(dbPath, startAt), spawned),
      );
      const results = await Promise.all(
        workers.map(async (worker, index) => {
          const [stdout, stderr, exitCode] = await Promise.all([
            new Response(worker.stdout as ReadableStream<Uint8Array>).text(),
            worker.stderr
              ? new Response(worker.stderr as ReadableStream<Uint8Array>).text()
              : "",
            worker.exited,
          ]);
          return {
            index,
            stdout: stdout.trim(),
            stderr: stderr.trim(),
            exitCode,
          };
        }),
      );
      for (const result of results) {
        if (result.exitCode !== 0 || result.stdout !== "OPENED:true") {
          throw new Error(
            `round ${round} worker ${result.index} failed (exit ${result.exitCode}, stdout ${JSON.stringify(result.stdout)}): ${result.stderr}`,
          );
        }
      }
    }
  });
});

describe("legacy lease_children migration", () => {
  it("adds the lifetime column with a default older builds can omit", () => {
    const dbPath = path.join(makeTempDir(), "legacy-children.sqlite");
    writeLegacyLeaseSchema(dbPath);
    const legacy = new Database(dbPath);
    try {
      legacy.exec(`
        CREATE TABLE lease_children (
          lease_id INTEGER NOT NULL REFERENCES leases(id) ON DELETE CASCADE,
          child_pid INTEGER NOT NULL,
          child_start_time TEXT,
          PRIMARY KEY (lease_id, child_pid)
        );
      `);
    } finally {
      legacy.close();
    }
    const db = openLeaseDatabase(dbPath);
    try {
      db.query(
        `INSERT INTO leases (owner_pid, priority, enqueued_at, state, wait_limit_ms)
         VALUES (1, 0, 1, 'held', 1)`,
      ).run();
      db.query(
        `INSERT INTO lease_children (lease_id, child_pid, child_start_time)
         VALUES (1, 2, 's-2')`,
      ).run();
      expect(
        db
          .query<{ extends_lifetime: number }, []>(
            "SELECT extends_lifetime FROM lease_children",
          )
          .get()?.extends_lifetime,
      ).toBe(0);
    } finally {
      db.close();
    }
  });
});
