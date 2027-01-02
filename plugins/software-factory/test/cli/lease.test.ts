import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  acquireLease,
  readLeaseStoreStatus,
  releaseLeaseById,
  repoLeaseScope,
} from "../../src/core/lease-store.js";
import { LEASE_PRIORITY_ENV } from "../../src/core/lease-priority.js";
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
import { startContinuousLeaseProbe } from "../helpers/lease-continuous-probe.js";

async function waitForLifetimeBind(
  dbPath: string,
  leaseId: number,
  commandPid: number,
): Promise<void> {
  await waitFor(() => {
    const db = new Database(dbPath, { readonly: true });
    try {
      const row = db
        .query(
          "SELECT 1 FROM lease_children WHERE lease_id = ? AND child_pid = ? AND extends_lifetime = 1",
        )
        .get(leaseId, commandPid);
      return row ? true : undefined;
    } finally {
      db.close();
    }
  }, "lifetime bind");
}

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
        "console.log('HELD');process.stdin.once('data',()=>process.exit(0));process.stdin.resume();setInterval(()=>{},60000);",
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

  it("stops the command and exits 126 when its lease is lost", async () => {
    const dbPath = path.join(makeTempDir(tempDirs), "leases.sqlite");
    const child = runFactory(
      [
        "lease",
        "run",
        "--semaphore",
        "lost=1",
        "--",
        process.execPath,
        "-e",
        "console.log('PID:' + process.pid);setInterval(() => {}, 60_000);",
      ],
      dbPath,
      spawned,
    );
    const line = await readLine(
      child.stdout as ReadableStream<Uint8Array>,
      "PID:",
    );
    const hold = readLeaseStoreStatus({ dbPath }).holds[0]!;
    expect(releaseLeaseById(hold.id, { dbPath })).toBe(true);
    expect(await child.exited).toBe(126);
    expect(hostOs().isProcessAlive(Number(line.slice("PID:".length)))).toBe(
      false,
    );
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

describe("factory lease run command death", () => {
  it.skipIf(IS_WIN)(
    "keeps the lease while its command lives after the CLI is killed",
    async () => {
      const dbPath = path.join(makeTempDir(tempDirs), "leases.sqlite");
      const cli = runFactory(
        [
          "lease",
          "run",
          "--semaphore",
          "orphan=1",
          "--",
          process.execPath,
          "-e",
          "console.log('READY:' + process.pid);setInterval(() => {}, 60_000);",
        ],
        dbPath,
        spawned,
      );
      const line = await readLine(
        cli.stdout as ReadableStream<Uint8Array>,
        "READY:",
      );
      const commandPid = Number(line.slice("READY:".length));
      try {
        const hold = readLeaseStoreStatus({ dbPath }).holds[0]!;
        expect(hold.ownerPid).toBe(commandPid);
        await waitForLifetimeBind(dbPath, hold.id, commandPid);
        cli.kill("SIGKILL");
        await cli.exited;
        expect(hostOs().isProcessAlive(commandPid)).toBe(true);

        const blocked = await collect(
          runFactory(
            [
              "lease",
              "run",
              "--semaphore",
              "orphan=1",
              "--wait-ms",
              "200",
              "--",
              process.execPath,
              "-e",
              "",
            ],
            dbPath,
            spawned,
          ),
        );
        expect(blocked.code).toBe(75);
        expect(readLeaseStoreStatus({ dbPath }).holds.map((h) => h.id)).toEqual(
          [hold.id],
        );

        process.kill(commandPid, "SIGKILL");
        await waitFor(
          () => (hostOs().isProcessAlive(commandPid) ? undefined : true),
          "command gone",
        );
        await using next = await acquireLease(
          {
            semaphores: [{ name: "orphan", max: 1, declaredIn: "test.yaml" }],
            priority: 0,
            waitLimitMs: 5_000,
          },
          { dbPath, pollMs: 10 },
        );
        expect(readLeaseStoreStatus({ dbPath }).holds.map((h) => h.id)).toEqual(
          [next.id],
        );
      } finally {
        if (hostOs().isProcessAlive(commandPid)) {
          process.kill(commandPid, "SIGKILL");
          await waitFor(
            () => (hostOs().isProcessAlive(commandPid) ? undefined : true),
            "command gone",
          );
        }
      }
    },
  );

  it.skipIf(IS_WIN)(
    "does not keep the lease when the command pid is reused",
    async () => {
      const dbPath = path.join(makeTempDir(tempDirs), "leases.sqlite");
      const cli = runFactory(
        [
          "lease",
          "run",
          "--semaphore",
          "reused=1",
          "--",
          process.execPath,
          "-e",
          "console.log('READY:' + process.pid);setInterval(() => {}, 60_000);",
        ],
        dbPath,
        spawned,
      );
      const line = await readLine(
        cli.stdout as ReadableStream<Uint8Array>,
        "READY:",
      );
      const commandPid = Number(line.slice("READY:".length));
      try {
        const hold = readLeaseStoreStatus({ dbPath }).holds[0]!;
        await waitForLifetimeBind(dbPath, hold.id, commandPid);
        cli.kill("SIGKILL");
        await cli.exited;
        const db = new Database(dbPath);
        try {
          const changed = db
            .query(
              "UPDATE lease_children SET child_start_time = ? WHERE lease_id = ? AND child_pid = ? AND extends_lifetime = 1",
            )
            .run("stale-start", hold.id, commandPid);
          expect(changed.changes).toBe(1);
          const changedOwner = db
            .query("UPDATE leases SET owner_start_time = ? WHERE id = ?")
            .run("stale-start", hold.id);
          expect(changedOwner.changes).toBe(1);
        } finally {
          db.close();
        }
        await using next = await acquireLease(
          {
            semaphores: [{ name: "reused", max: 1, declaredIn: "test.yaml" }],
            priority: 0,
            waitLimitMs: 5_000,
          },
          { dbPath, pollMs: 10 },
        );
        expect(next.id).not.toBe(hold.id);
        expect(hostOs().isProcessAlive(commandPid)).toBe(true);
      } finally {
        if (hostOs().isProcessAlive(commandPid)) {
          process.kill(commandPid, "SIGKILL");
          await waitFor(
            () => (hostOs().isProcessAlive(commandPid) ? undefined : true),
            "command gone",
          );
        }
      }
    },
  );

  it.skipIf(IS_WIN)(
    "does not run the command when binding it to the lease fails",
    async () => {
      const dir = makeTempDir(tempDirs);
      const dbPath = path.join(dir, "leases.sqlite");
      const marker = path.join(dir, "ran.txt");
      const lease = await acquireLease(
        {
          semaphores: [{ name: "bindblock", max: 1, declaredIn: "test.yaml" }],
          priority: 0,
          waitLimitMs: 0,
        },
        { dbPath },
      );
      await lease.release();
      const db = new Database(dbPath);
      try {
        db.exec(
          "CREATE TRIGGER block_lifetime_bind BEFORE INSERT ON lease_children BEGIN SELECT RAISE(ABORT, 'bind failed'); END;",
        );
      } finally {
        db.close();
      }
      const result = await collect(
        runFactory(
          [
            "lease",
            "run",
            "--semaphore",
            "bindblock=1",
            "--",
            process.execPath,
            "-e",
            `require('node:fs').writeFileSync(${JSON.stringify(marker)},'ran');`,
          ],
          dbPath,
          spawned,
        ),
      );
      expect(result.code).not.toBe(0);
      expect(fs.existsSync(marker)).toBe(false);
      expect(readLeaseStoreStatus({ dbPath }).holds).toHaveLength(0);
    },
  );

  it.skipIf(IS_WIN)(
    "keeps the lease held while draining descendants after the command exits",
    async () => {
      const dir = makeTempDir(tempDirs);
      const dbPath = path.join(dir, "leases.sqlite");
      const pidFile = path.join(dir, "descendant.pid");
      const shellPidFile = path.join(dir, "shell.pid");
      const gateFile = path.join(dir, "gate");
      const cmd =
        `trap '' TERM; sleep 60 & echo $! > ${JSON.stringify(pidFile)}; ` +
        `echo $$ > ${JSON.stringify(shellPidFile)}; ` +
        `while [ ! -e ${JSON.stringify(gateFile)} ]; do sleep 0.02; done; exit 0`;
      const cli = runFactory(
        ["lease", "run", "--semaphore", "drain=1", "--", "sh", "-c", cmd],
        dbPath,
        spawned,
      );
      await waitFor(
        () =>
          fs.existsSync(pidFile) && fs.existsSync(shellPidFile)
            ? true
            : undefined,
        "pid files",
      );
      const descendantPid = Number(fs.readFileSync(pidFile, "utf8").trim());
      const shellPid = Number(fs.readFileSync(shellPidFile, "utf8").trim());
      expect(descendantPid).toBeGreaterThan(0);
      expect(shellPid).toBeGreaterThan(0);
      await waitFor(
        () => (hostOs().isProcessAlive(shellPid) ? true : undefined),
        "command waiting before exit",
      );
      expect(hostOs().isProcessAlive(descendantPid)).toBe(true);
      expect(readLeaseStoreStatus({ dbPath }).holds).toHaveLength(1);
      const probe = startContinuousLeaseProbe(dbPath, "drain", descendantPid);
      try {
        await waitFor(
          () => (probe.attempts() >= 5 ? true : undefined),
          "continuous lease probe attempts",
        );
        const attemptsBeforeExit = probe.attempts();
        fs.writeFileSync(gateFile, "");
        expect(await cli.exited).toBe(0);
        await probe.stop();
        expect(probe.attempts()).toBeGreaterThan(attemptsBeforeExit);
        expect(probe.leaked()).toBe(false);
      } finally {
        await probe.stop();
      }
      await waitFor(
        () => (hostOs().isProcessAlive(descendantPid) ? undefined : true),
        "descendant gone",
      );
      expect(readLeaseStoreStatus({ dbPath }).holds).toHaveLength(0);
    },
  );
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
        "console.log('HELD');process.stdin.once('data',()=>process.exit(0));process.stdin.resume();setInterval(()=>{},60000);",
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
          targetScope: "machine",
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

describe("factory lease gate lookup", () => {
  function writeGateRepo(repoDir: string): void {
    fs.mkdirSync(path.join(repoDir, ".factory"), { recursive: true });
    fs.writeFileSync(
      path.join(repoDir, ".factory", "repo.yaml"),
      [
        "baseBranch: main",
        "semaphores:",
        "  - name: gate-sem",
        "    max: 1",
        "  - name: extra-sem",
        "    max: 2",
        "gates:",
        "  - id: probe",
        "    command: 'true'",
        "    semaphores: [gate-sem]",
        "    minimum:",
        "      memoryMb: 1",
        "  - id: minimum-only",
        "    command: 'true'",
        "    minimum:",
        "      memoryMb: 1",
        "",
      ].join("\n"),
      "utf8",
    );
  }

  it("takes the gate's semaphores and minimum, merges explicit options, and exports the CPU share", async () => {
    const dir = makeTempDir(tempDirs);
    const dbPath = path.join(dir, "leases.sqlite");
    const repoDir = path.join(dir, "repo");
    writeGateRepo(repoDir);
    const holder = runFactory(
      [
        "lease",
        "run",
        "--repo",
        repoDir,
        "--gate",
        "probe",
        "--scope",
        "repo",
        "--semaphore",
        "gate-sem=3",
        "--semaphore",
        "extra-sem",
        "--",
        process.execPath,
        "-e",
        "console.log('SHARE:' + process.env.FACTORY_GATE_CPUS + ' HELD');process.stdin.once('data',()=>process.exit(0));process.stdin.resume();setInterval(()=>{},60000);",
      ],
      dbPath,
      spawned,
    );
    const line = await readLine(
      holder.stdout as ReadableStream<Uint8Array>,
      "SHARE:",
    );
    expect(line).toBe(
      `SHARE:${Math.max(1, Math.floor(os.cpus().length / 3))} HELD`,
    );
    const hold = readLeaseStoreStatus({ dbPath }).holds[0];
    expect(hold?.minimum).toEqual({ memoryMb: 1 });
    expect(
      hold?.semaphores.map((sem) => `${sem.scope}:${sem.name}=${sem.max}`),
    ).toEqual([
      `${repoLeaseScope(repoDir)}:extra-sem=2`,
      `${repoLeaseScope(repoDir)}:gate-sem=3`,
    ]);
    writeInput(holder, "go\n");
    expect(await holder.exited).toBe(0);

    const minimumOnly = await collect(
      runFactory(
        [
          "lease",
          "run",
          "--repo",
          repoDir,
          "--gate",
          "minimum-only",
          "--",
          process.execPath,
          "-e",
          "console.log('SHARE:' + (process.env.FACTORY_GATE_CPUS ?? 'unset'))",
        ],
        dbPath,
        spawned,
      ),
    );
    expect(minimumOnly.code).toBe(0);
    expect(minimumOnly.stdout.trim()).toBe("SHARE:unset");
  });

  it("acquires a gate's request in script form and rejects an unknown gate", async () => {
    const dir = makeTempDir(tempDirs);
    const dbPath = path.join(dir, "leases.sqlite");
    const repoDir = path.join(dir, "repo");
    writeGateRepo(repoDir);
    const acquired = await collect(
      runFactory(
        ["lease", "acquire", "--repo", repoDir, "--gate", "probe", "--json"],
        dbPath,
        spawned,
      ),
    );
    expect(acquired.code).toBe(0);
    const parsed = JSON.parse(acquired.stdout) as {
      id: number;
      semaphores: {
        name: string;
        max: number;
        scope?: string;
        declaredIn: string;
        tier: number;
      }[];
      minimum?: { cores?: number; memoryMb?: number };
    };
    expect(parsed.semaphores).toEqual([
      {
        name: "gate-sem",
        max: 1,
        declaredIn: expect.stringContaining("repo.yaml"),
        scope: repoLeaseScope(repoDir),
        tier: 5,
      },
    ]);
    expect(parsed.minimum).toEqual({ memoryMb: 1 });
    await collect(
      runFactory(["lease", "release", String(parsed.id)], dbPath, spawned),
    );

    const unknown = await collect(
      runFactory(
        [
          "lease",
          "run",
          "--repo",
          repoDir,
          "--gate",
          "missing",
          "--",
          process.execPath,
          "-e",
          "process.exit(0)",
        ],
        dbPath,
        spawned,
      ),
    );
    expect(unknown.code).toBe(1);
    expect(unknown.stderr).toContain('unknown gate "missing"');
  });

  it("keeps an enclosing lease's CPU share in nested lease run", async () => {
    const dir = makeTempDir(tempDirs);
    const dbPath = path.join(dir, "leases.sqlite");
    const repoDir = path.join(dir, "repo");
    writeGateRepo(repoDir);
    // Held here on a fixed snapshot: the host's free cores decide nothing.
    await using outer = await acquireLease(
      {
        semaphores: [
          {
            name: "outer-sem",
            max: 1,
            declaredIn: "test",
            scope: repoLeaseScope(repoDir),
          },
        ],
        minimum: { cores: 2 },
        priority: 0,
        waitLimitMs: 0,
      },
      {
        dbPath,
        resources: () => ({
          totalCores: 8,
          totalMemoryMb: 16_384,
          freeCores: 8,
          freeCpuPercent: 100,
        }),
      },
    );
    const result = await collect(
      runFactory(
        [
          "lease",
          "run",
          "--repo",
          repoDir,
          "--gate",
          "minimum-only",
          "--",
          process.execPath,
          "-e",
          "console.log('NESTED:' + (process.env.FACTORY_GATE_CPUS ?? 'unset'))",
        ],
        dbPath,
        spawned,
        // What an enclosing `lease run` exports to its command.
        { env: { ...outer.env(), FACTORY_GATE_CPUS: "2" } },
      ),
    );
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("NESTED:2");
  });

  it("keeps gate semaphore scopes when --scope is passed", async () => {
    const dir = makeTempDir(tempDirs);
    const dbPath = path.join(dir, "leases.sqlite");
    const repoDir = path.join(dir, "repo");
    fs.mkdirSync(path.join(repoDir, ".factory"), { recursive: true });
    fs.writeFileSync(
      path.join(repoDir, ".factory", "repo.yaml"),
      [
        "baseBranch: main",
        "semaphores:",
        "  - name: gate-sem",
        "    max: 1",
        "gates:",
        "  - id: probe",
        "    command: 'true'",
        "    semaphores: [gate-sem, heavy]",
        "",
      ].join("\n"),
      "utf8",
    );
    fs.writeFileSync(
      path.join(repoDir, ".factory", "process.yaml"),
      ["semaphores:", "  - name: heavy", "    max: 1", ""].join("\n"),
      "utf8",
    );
    const holder = runFactory(
      [
        "lease",
        "run",
        "--repo",
        repoDir,
        "--gate",
        "probe",
        "--scope",
        "repo",
        "--semaphore",
        "gate-sem=3",
        "--",
        process.execPath,
        "-e",
        "console.log('HELD');process.stdin.once('data',()=>process.exit(0));process.stdin.resume();setInterval(()=>{},60000);",
      ],
      dbPath,
      spawned,
    );
    await readLine(holder.stdout as ReadableStream<Uint8Array>, "HELD");
    const hold = readLeaseStoreStatus({ dbPath }).holds[0];
    expect(
      hold?.semaphores
        .map((sem) => `${sem.scope}:${sem.name}=${sem.max}`)
        .sort(),
    ).toEqual(
      [`${repoLeaseScope(repoDir)}:gate-sem=3`, "machine:heavy=1"].sort(),
    );
    writeInput(holder, "go\n");
    expect(await holder.exited).toBe(0);
  });
});

describe("factory lease priority", () => {
  it("defaults priority from FACTORY_LEASE_PRIORITY and lets --priority win", async () => {
    const dir = makeTempDir(tempDirs);
    const dbPath = path.join(dir, "leases.sqlite");
    const env = { [LEASE_PRIORITY_ENV]: "7" };
    const fromEnv = await collect(
      runFactory(
        ["lease", "acquire", "--semaphore", "env-pri=2", "--json"],
        dbPath,
        spawned,
        { env },
      ),
    );
    expect(fromEnv.code).toBe(0);
    const envLease = JSON.parse(fromEnv.stdout) as {
      id: number;
      priority: number;
    };
    expect(envLease.priority).toBe(7);
    expect(
      readLeaseStoreStatus({ dbPath }).holds.find((h) => h.id === envLease.id)
        ?.priority,
    ).toBe(7);
    await collect(
      runFactory(["lease", "release", String(envLease.id)], dbPath, spawned),
    );

    const explicit = await collect(
      runFactory(
        [
          "lease",
          "acquire",
          "--semaphore",
          "env-pri=2",
          "--priority",
          "2",
          "--json",
        ],
        dbPath,
        spawned,
        { env },
      ),
    );
    expect(explicit.code).toBe(0);
    const explicitLease = JSON.parse(explicit.stdout) as {
      id: number;
      priority: number;
    };
    expect(explicitLease.priority).toBe(2);
    expect(
      readLeaseStoreStatus({ dbPath }).holds.find(
        (h) => h.id === explicitLease.id,
      )?.priority,
    ).toBe(2);
    await collect(
      runFactory(
        ["lease", "release", String(explicitLease.id)],
        dbPath,
        spawned,
      ),
    );
  });

  it("exports the resolved priority to a lease run command", async () => {
    const dir = makeTempDir(tempDirs);
    const dbPath = path.join(dir, "leases.sqlite");
    const runWith = (args: string[], env: Record<string, string>) =>
      collect(
        runFactory(
          [
            "lease",
            "run",
            ...args,
            "--",
            process.execPath,
            "-e",
            `console.log('PRIORITY:' + (process.env[${JSON.stringify(LEASE_PRIORITY_ENV)}] ?? 'unset'))`,
          ],
          dbPath,
          spawned,
          { env },
        ),
      );
    const inherited = await runWith(["--semaphore", "p=1"], {
      [LEASE_PRIORITY_ENV]: "7",
    });
    expect(inherited.code).toBe(0);
    expect(inherited.stdout.trim()).toBe("PRIORITY:7");
    const explicit = await runWith(["--semaphore", "p=1", "--priority", "3"], {
      [LEASE_PRIORITY_ENV]: "7",
    });
    expect(explicit.code).toBe(0);
    expect(explicit.stdout.trim()).toBe("PRIORITY:3");
  });
});
