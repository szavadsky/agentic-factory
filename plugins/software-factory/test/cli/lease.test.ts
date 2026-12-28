import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  acquireLease,
  readLeaseStoreStatus,
  releaseLeaseById,
  repoLeaseScope,
} from "../../src/core/lease-store.js";
import { hostOs } from "../../src/core/os/index.js";
import { RUN_WAITS_PATH_ENV, runWaitsMs } from "../../src/core/run-budget.js";
import {
  cleanupLeaseTest,
  collect,
  FACTORY_BIN,
  IS_WIN,
  makeTempDir,
  runFactory,
  writeInput,
} from "../helpers/lease-cli.js";
import { readLine, waitFor } from "../helpers/lease-process.js";

const tempDirs: string[] = [];
const spawned: ReturnType<typeof Bun.spawn>[] = [];

afterEach(async () => {
  await cleanupLeaseTest(spawned, tempDirs);
});

describe("factory lease run", () => {
  it("passes stdout, stderr, stdin, trailing flags and exit code through lease run", async () => {
    const dbPath = path.join(makeTempDir(tempDirs), "leases.sqlite");
    const script =
      "const input = await new Response(Bun.stdin.stream()).text();" +
      "process.stdout.write('OUT:' + input + ':' + process.argv.slice(1).join(','));" +
      "process.stderr.write('ERR:detail');process.exit(42);";
    const child = runFactory(
      [
        "lease",
        "run",
        "--semaphore",
        "pass=1",
        "--",
        process.execPath,
        "-e",
        script,
        "--",
        "--help",
        "--weird=1",
      ],
      dbPath,
      spawned,
    );
    writeInput(child, "hello");
    const result = await collect(child);
    expect(result.code).toBe(42);
    expect(result.stdout).toBe("OUT:hello:--help,--weird=1");
    expect(result.stderr).toBe("ERR:detail");
    expect(readLeaseStoreStatus({ dbPath }).holds).toHaveLength(0);
  });

  it("holds the lease while running, times out competitors with 75, and releases on exit", async () => {
    const dir = makeTempDir(tempDirs);
    const dbPath = path.join(dir, "leases.sqlite");
    const marker = path.join(dir, "ran.txt");
    const holder = runFactory(
      [
        "lease",
        "run",
        "--semaphore",
        "gate=1",
        "--",
        process.execPath,
        "-e",
        "console.log('HELD');process.stdin.once('data',()=>process.exit(0));process.stdin.resume();",
      ],
      dbPath,
      spawned,
    );
    await readLine(holder.stdout as ReadableStream<Uint8Array>, "HELD");
    expect(readLeaseStoreStatus({ dbPath }).holds[0]?.semaphores[0]?.name).toBe(
      "gate",
    );

    const blocked = runFactory(
      [
        "lease",
        "run",
        "--semaphore",
        "gate=1",
        "--wait-ms",
        "120",
        "--",
        process.execPath,
        "-e",
        `require('node:fs').writeFileSync(${JSON.stringify(marker)},'ran');`,
      ],
      dbPath,
      spawned,
    );
    const blockedResult = await collect(blocked);
    expect(blockedResult.code).toBe(75);
    expect(blockedResult.stderr).toContain("timed out");
    expect(fs.existsSync(marker)).toBe(false);

    writeInput(holder, "go\n");
    expect(await holder.exited).toBe(0);
    expect(readLeaseStoreStatus({ dbPath }).holds).toHaveLength(0);
  });

  it("records a granted queue wait in the shared wait log", async () => {
    const dir = makeTempDir(tempDirs);
    const dbPath = path.join(dir, "leases.sqlite");
    const waitsPath = path.join(dir, "waits.jsonl");
    fs.writeFileSync(waitsPath, "");
    const hold = await acquireLease(
      {
        semaphores: [{ name: "waitlog", max: 1, declaredIn: "test.yaml" }],
        priority: 0,
        waitLimitMs: 5_000,
      },
      { dbPath },
    );
    try {
      const waiter = runFactory(
        ["lease", "acquire", "--semaphore", "waitlog=1", "--wait-ms", "5000"],
        dbPath,
        spawned,
        { env: { [RUN_WAITS_PATH_ENV]: waitsPath } },
      );
      await waitFor(
        () =>
          readLeaseStoreStatus({ dbPath }).waiting.length === 1
            ? true
            : undefined,
        "waiter queued",
      );
      await waitFor(
        () => (runWaitsMs(waitsPath) >= 150 ? true : undefined),
        "wait log reaching 150ms",
      );
      await hold.release();
      const result = await collect(waiter);
      expect(result.code).toBe(0);
      const leaseId = Number(result.stdout.trim());
      expect(leaseId).toBeGreaterThan(0);
      releaseLeaseById(leaseId, { dbPath });
      const phases = fs
        .readFileSync(waitsPath, "utf8")
        .trim()
        .split("\n")
        .map((line) => (JSON.parse(line) as { phase: string }).phase);
      expect(phases).toEqual(["start", "end"]);
      expect(runWaitsMs(waitsPath)).toBeGreaterThanOrEqual(150);
    } finally {
      await hold.release();
    }
  });

  it.skipIf(IS_WIN)(
    "ends background grandchildren (including SIGTERM-ignoring ones) before releasing",
    async () => {
      const dir = makeTempDir(tempDirs);
      const dbPath = path.join(dir, "leases.sqlite");
      const pidsFile = path.join(dir, "pids.txt");
      const cmd = [
        "sleep 60 </dev/null >/dev/null 2>&1 &",
        "p1=$!",
        "sh -c 'trap \"\" TERM; sleep 60' </dev/null >/dev/null 2>&1 &",
        "p2=$!",
        `printf '%s\\n%s\\n' "$p1" "$p2" > ${JSON.stringify(pidsFile)}`,
        "echo DONE",
        "exit 0",
      ].join("\n");
      const result = await collect(
        runFactory(
          ["lease", "run", "--semaphore", "tree=1", "--", "sh", "-c", cmd],
          dbPath,
          spawned,
        ),
      );
      expect(result.code).toBe(0);
      expect(result.stdout).toContain("DONE");
      expect(readLeaseStoreStatus({ dbPath }).holds).toHaveLength(0);
      const pids = fs
        .readFileSync(pidsFile, "utf8")
        .trim()
        .split("\n")
        .map(Number);
      expect(pids).toHaveLength(2);
      for (const pid of pids) expect(hostOs().isProcessAlive(pid)).toBe(false);
    },
  );

  it.skipIf(!IS_WIN)(
    "terminates background grandchildren inside the Windows Job Object before releasing",
    async () => {
      const dir = makeTempDir(tempDirs);
      const dbPath = path.join(dir, "leases.sqlite");
      const pidFile = path.join(dir, "child.pid");
      const script =
        `const fs = require('node:fs');` +
        `const bg = Bun.spawn([process.execPath, '-e', 'setTimeout(() => {}, 60000)'], { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' });` +
        `bg.unref();` +
        `fs.writeFileSync(${JSON.stringify(pidFile)}, String(bg.pid));` +
        `console.log('DONE');process.exit(0);`;
      const result = await collect(
        runFactory(
          [
            "lease",
            "run",
            "--semaphore",
            "wintree=1",
            "--",
            process.execPath,
            "-e",
            script,
          ],
          dbPath,
          spawned,
        ),
      );
      expect(result.code).toBe(0);
      expect(result.stdout).toContain("DONE");
      expect(readLeaseStoreStatus({ dbPath }).holds).toHaveLength(0);
      const pid = Number(fs.readFileSync(pidFile, "utf8").trim());
      expect(pid).toBeGreaterThan(0);
      expect(hostOs().isProcessAlive(pid)).toBe(false);
    },
  );

  it.skipIf(IS_WIN)(
    "terminates the command group on SIGTERM and releases the lease",
    async () => {
      const dir = makeTempDir(tempDirs);
      const dbPath = path.join(dir, "leases.sqlite");
      const pidFile = path.join(dir, "child.pid");
      const cmd = [
        "sleep 60 </dev/null >/dev/null 2>&1 &",
        `echo $! > ${JSON.stringify(pidFile)}`,
        "echo READY",
        "wait",
      ].join("\n");
      const child = runFactory(
        ["lease", "run", "--semaphore", "sig=1", "--", "sh", "-c", cmd],
        dbPath,
        spawned,
      );
      await readLine(child.stdout as ReadableStream<Uint8Array>, "READY");
      const grandchildPid = Number(fs.readFileSync(pidFile, "utf8").trim());
      expect(hostOs().isProcessAlive(grandchildPid)).toBe(true);
      child.kill("SIGTERM");
      expect(await child.exited).toBe(143);
      expect(hostOs().isProcessAlive(grandchildPid)).toBe(false);
      expect(readLeaseStoreStatus({ dbPath }).holds).toHaveLength(0);
    },
  );

  it("returns 127 when the command cannot be found and releases the lease", async () => {
    const dbPath = path.join(makeTempDir(tempDirs), "leases.sqlite");
    const child = runFactory(
      ["lease", "run", "--semaphore", "miss=1", "--", "nonexistent-sf-cmd-xyz"],
      dbPath,
      spawned,
    );
    expect((await collect(child)).code).toBe(127);
    expect(readLeaseStoreStatus({ dbPath }).holds).toHaveLength(0);
  });
});

describe("factory lease nested run", () => {
  it("allows a nested lease run to reuse the same machine-scoped semaphore", async () => {
    const dbPath = path.join(makeTempDir(tempDirs), "leases.sqlite");
    const result = await collect(
      runFactory(
        [
          "lease",
          "run",
          "--semaphore",
          "gate=1",
          "--scope",
          "machine",
          "--wait-ms",
          "1000",
          "--",
          process.execPath,
          FACTORY_BIN,
          "lease",
          "run",
          "--semaphore",
          "gate=1",
          "--scope",
          "machine",
          "--wait-ms",
          "600",
          "--",
          process.execPath,
          "-e",
          "console.log('NESTED_OK')",
        ],
        dbPath,
        spawned,
      ),
    );
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("NESTED_OK");
    expect(readLeaseStoreStatus({ dbPath }).holds).toHaveLength(0);
  });
});

describe("factory lease config lookup", () => {
  it("resolves bare --semaphore names from repo config with repo scope", async () => {
    const dir = makeTempDir(tempDirs);
    const dbPath = path.join(dir, "leases.sqlite");
    const repoDir = path.join(dir, "repo");
    fs.mkdirSync(path.join(repoDir, ".factory"), { recursive: true });
    fs.writeFileSync(
      path.join(repoDir, ".factory", "repo.yaml"),
      "baseBranch: main\nsemaphores:\n  - name: repo-gate\n    max: 1\n",
      "utf8",
    );
    const holder = runFactory(
      [
        "lease",
        "run",
        "--repo",
        repoDir,
        "--semaphore",
        "repo-gate",
        "--",
        process.execPath,
        "-e",
        "console.log('HELD');process.stdin.once('data',()=>process.exit(0));process.stdin.resume();",
      ],
      dbPath,
      spawned,
    );
    await readLine(holder.stdout as ReadableStream<Uint8Array>, "HELD");
    const hold = readLeaseStoreStatus({ dbPath }).holds[0];
    expect(hold?.semaphores[0]?.scope).toBe(repoLeaseScope(repoDir));
    expect(hold?.semaphores[0]?.declaredIn).toContain(
      path.join(".factory", "repo.yaml"),
    );
    writeInput(holder, "go\n");
    expect(await holder.exited).toBe(0);

    const unknownRes = await collect(
      runFactory(
        [
          "lease",
          "run",
          "--repo",
          repoDir,
          "--semaphore",
          "unknown-gate",
          "--",
          process.execPath,
          "-e",
          "process.exit(0)",
        ],
        dbPath,
        spawned,
      ),
    );
    expect(unknownRes.code).toBe(1);
    expect(unknownRes.stderr).toContain("not declared in config");
  });

  it("merges backpressure rules across layers and rejects conflicting declarations", async () => {
    const dir = makeTempDir(tempDirs);
    const dbPath = path.join(dir, "leases.sqlite");
    const repoDir = path.join(dir, "repo");
    fs.mkdirSync(path.join(repoDir, ".factory"), { recursive: true });
    fs.writeFileSync(
      path.join(repoDir, ".factory", "repo.yaml"),
      "baseBranch: main\nsemaphores:\n  - name: gate\n    max: 1\n",
      "utf8",
    );
    fs.writeFileSync(
      path.join(repoDir, ".factory", "process.yaml"),
      [
        "semaphores:",
        "  - name: gate",
        "    max: 1",
        "    backpressure:",
        "      - target: tasks",
        "        triggerAt: 2",
        "        releaseAt: 0",
        "        limit: 1",
        "  - name: conflict-max",
        "    max: 2",
        "  - name: conflict-bp",
        "    max: 1",
        "    backpressure:",
        "      - target: tasks",
        "        triggerAt: 1",
        "        releaseAt: 0",
        "        limit: 1",
        "",
      ].join("\n"),
      "utf8",
    );
    const runConfig = path.join(dir, "run.yaml");
    fs.writeFileSync(
      runConfig,
      [
        "semaphores:",
        "  - name: conflict-max",
        "    max: 3",
        "  - name: conflict-bp",
        "    max: 1",
        "    backpressure:",
        "      - target: tasks",
        "        triggerAt: 2",
        "        releaseAt: 0",
        "        limit: 1",
        "",
      ].join("\n"),
      "utf8",
    );

    const acq = await collect(
      runFactory(
        [
          "lease",
          "acquire",
          "--repo",
          repoDir,
          "--run-config",
          runConfig,
          "--semaphore",
          "gate",
        ],
        dbPath,
        spawned,
      ),
    );
    expect(acq.code).toBe(0);
    const leaseId = Number(acq.stdout.trim());
    const db = new Database(dbPath, { readonly: true });
    try {
      const rows = db
        .query(
          "SELECT scope, name, rule_json FROM lease_backpressure_rules WHERE lease_id = ?",
        )
        .all(leaseId) as { scope: string; name: string; rule_json: string }[];
      expect(rows).toHaveLength(1);
      expect(rows[0]?.scope).toBe(repoLeaseScope(repoDir));
      expect(rows[0]?.name).toBe("gate");
      expect(JSON.parse(rows[0]!.rule_json)).toEqual([
        {
          target: "tasks",
          triggerAt: 2,
          releaseAt: 0,
          limit: 1,
        },
      ]);
    } finally {
      db.close();
    }
    expect(
      (
        await collect(
          runFactory(["lease", "release", String(leaseId)], dbPath, spawned),
        )
      ).code,
    ).toBe(0);

    const maxConflict = await collect(
      runFactory(
        [
          "lease",
          "acquire",
          "--repo",
          repoDir,
          "--run-config",
          runConfig,
          "--semaphore",
          "conflict-max",
        ],
        dbPath,
        spawned,
      ),
    );
    expect(maxConflict.code).toBe(1);
    expect(maxConflict.stderr).toContain('semaphore "conflict-max"');
    expect(maxConflict.stderr).toContain("max 3");

    const bpConflict = await collect(
      runFactory(
        [
          "lease",
          "acquire",
          "--repo",
          repoDir,
          "--run-config",
          runConfig,
          "--semaphore",
          "conflict-bp",
        ],
        dbPath,
        spawned,
      ),
    );
    expect(bpConflict.code).toBe(1);
    expect(bpConflict.stderr).toContain('semaphore "conflict-bp"');
    expect(bpConflict.stderr).toContain("backpressure rule targeting");
  });
});
