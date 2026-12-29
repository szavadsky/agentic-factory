import { describe, expect, it } from "bun:test";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  acquireLease,
  readLeaseStoreStatus,
  repoLeaseScope,
} from "../../src/core/lease-store.js";
import { TESTS_GATE_WAIT_ENV } from "../../scripts/gate-lease-env.js";
import {
  STORE_MODULE,
  RUNNER,
  fixtureEnv,
  gateHolders,
  occupyGate,
  runFixtureTest,
  setupGateFixture,
  waitForFixtureFile,
  waitPreloadExit,
  writePassingTest,
  writeObserverTest,
  writeTestFile,
} from "../helpers/clean-env-fixture.js";
import { waitFor } from "../helpers/lease-process.js";

describe("clean-env parallel preload sharing", () => {
  it("takes one shared tests-gate lease per raw invocation, owned by the top bun test pid", async () => {
    const fixture = setupGateFixture({ max: 2 });
    const observed = path.join(fixture.dir, "observed.jsonl");
    const files = ["a.test.ts", "b.test.ts", "c.test.ts"].map((name) =>
      writeObserverTest(fixture.dir, name, observed),
    );
    const child = spawn(process.execPath, ["test", "--parallel=3", ...files], {
      cwd: fixture.dir,
      env: fixtureEnv(fixture),
      stdio: ["ignore", "pipe", "pipe"],
    });
    const result = await waitPreloadExit(child);
    expect(result.code).toBe(0);
    const observations = fs
      .readFileSync(observed, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as number[]);
    expect(observations).toHaveLength(3);
    for (const owners of observations) {
      expect(owners).toEqual([child.pid ?? -1]);
    }
  });

  it("credits exactly one unit under startup contention and frees it on invocation exit", async () => {
    const fixture = setupGateFixture({ max: 2 });
    const observed = path.join(fixture.dir, "observed.jsonl");
    const files = ["a.test.ts", "b.test.ts", "c.test.ts"].map((name) =>
      writeObserverTest(fixture.dir, name, observed),
    );
    const releases = await occupyGate(fixture, 2, 2);
    const child = spawn(process.execPath, ["test", "--parallel=3", ...files], {
      cwd: fixture.dir,
      env: fixtureEnv(fixture),
      stdio: ["ignore", "pipe", "pipe"],
    });
    try {
      await waitFor(
        () =>
          readLeaseStoreStatus({ dbPath: fixture.dbPath }).waiting.some(
            (row) =>
              row.ownerPid === child.pid &&
              row.semaphores.some((sem) => sem.name === "tests-gate"),
          )
            ? true
            : undefined,
        "raw bun test waiting for tests-gate",
        20_000,
      );
      await Bun.sleep(300);
      const waiting = readLeaseStoreStatus({
        dbPath: fixture.dbPath,
      }).waiting.filter(
        (row) =>
          row.ownerPid === child.pid &&
          row.semaphores.some((sem) => sem.name === "tests-gate"),
      );
      expect(waiting).toHaveLength(1);
      await releases[0]!();
      const result = await waitPreloadExit(child);
      expect(result.code).toBe(0);
      const observations = fs
        .readFileSync(observed, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as number[]);
      expect(observations).toHaveLength(3);
      for (const owners of observations) {
        expect(owners.filter((pid) => pid === child.pid)).toHaveLength(1);
        expect(owners.filter((pid) => pid !== child.pid)).toHaveLength(1);
      }
    } finally {
      await releases[1]!();
    }
    // The invocation is gone: its unit is free again.
    const next = await acquireLease(
      {
        semaphores: [
          {
            name: "tests-gate",
            max: 2,
            declaredIn: fixture.configPath,
            scope: repoLeaseScope(fixture.dir),
          },
        ],
        priority: 0,
        waitLimitMs: 1_000,
      },
      { dbPath: fixture.dbPath },
    );
    await next.release();
  });

  it("does not free the shared unit when one parallel worker exits", async () => {
    const fixture = setupGateFixture({ max: 1 });
    const doneA = path.join(fixture.dir, "a-done");
    const runningB = path.join(fixture.dir, "b-running");
    const observed = path.join(fixture.dir, "observed.json");
    writePassingTest(fixture.dir, "a.test.ts", doneA);
    writeTestFile(
      fixture.dir,
      "b.test.ts",
      [
        'import { expect, it } from "bun:test";',
        'import fs from "node:fs";',
        `import { readLeaseStoreStatus } from ${JSON.stringify(STORE_MODULE)};`,
        'it("b", async () => {',
        `  while (!fs.existsSync(${JSON.stringify(doneA)})) await Bun.sleep(15);`,
        `  fs.writeFileSync(${JSON.stringify(runningB)}, "b");`,
        "  await Bun.sleep(500);",
        '  const status = readLeaseStoreStatus({ dbPath: process.env.FIXTURE_LEASE_DB ?? "" });',
        '  const owners = status.holds.filter((hold) => hold.semaphores.some((sem) => sem.name === "tests-gate")).map((hold) => hold.ownerPid);',
        `  fs.writeFileSync(${JSON.stringify(observed)}, JSON.stringify(owners));`,
        "  expect(true).toBe(true);",
        "});",
      ].join("\n"),
    );
    const child = spawn(
      process.execPath,
      ["test", "--parallel=2", "a.test.ts", "b.test.ts"],
      {
        cwd: fixture.dir,
        env: fixtureEnv(fixture),
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    try {
      await waitForFixtureFile(doneA);
      await waitForFixtureFile(runningB);
      await Bun.sleep(100);
      const holds = gateHolders(fixture.dbPath);
      expect(holds).toHaveLength(1);
      expect(holds[0]?.ownerPid).toBe(child.pid);
      const result = await waitPreloadExit(child);
      expect(result.code).toBe(0);
      expect(JSON.parse(fs.readFileSync(observed, "utf8"))).toEqual([
        child.pid,
      ]);
    } finally {
      if (child.exitCode === null) child.kill("SIGKILL");
    }
  });

  it("nested raw bun test and runner spawned inside a raw test do not deadlock", () => {
    const fixture = setupGateFixture({ max: 1 });
    const innerMarker = path.join(fixture.dir, "inner-ran.txt");
    const inner = writePassingTest(fixture.dir, "inner.test.ts", innerMarker);
    const outer = writeTestFile(
      fixture.dir,
      "outer.test.ts",
      [
        'import { expect, it } from "bun:test";',
        'import { spawnSync } from "node:child_process";',
        'it("spawns nested raw bun test and runner", () => {',
        "  const env = { ...process.env };",
        "  delete env.FACTORY_JUNIT_PATH;",
        "  delete env.FACTORY_FLAKE_PATH;",
        `  const raw = spawnSync(process.execPath, ["test", ${JSON.stringify(inner)}], { cwd: ${JSON.stringify(fixture.dir)}, env, encoding: "utf8" });`,
        "  expect(raw.status).toBe(0);",
        `  const run = spawnSync(process.execPath, [${JSON.stringify(RUNNER)}, ${JSON.stringify(inner)}], { cwd: ${JSON.stringify(fixture.dir)}, env, encoding: "utf8" });`,
        "  expect(run.status).toBe(0);",
        "}, 60_000);",
      ].join("\n"),
    );
    const result = runFixtureTest(fixture, [outer], {
      [TESTS_GATE_WAIT_ENV]: "1",
    });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    expect(fs.existsSync(innerMarker)).toBe(true);
  });

  it("stops a parallel raw admission refusal after one wait", async () => {
    const fixture = setupGateFixture({ max: 1 });
    const marker = path.join(fixture.dir, "completed");
    const files = ["a", "b", "c", "d", "e", "f", "g", "h"].map((letter) =>
      writePassingTest(fixture.dir, `${letter}.test.ts`, marker),
    );
    const releases = await occupyGate(fixture, 1, 1);
    try {
      const started = Date.now();
      const result = runFixtureTest(fixture, ["--parallel=2", ...files], {
        [TESTS_GATE_WAIT_ENV]: "6",
      });
      const elapsed = Date.now() - started;
      expect(result.status).not.toBe(0);
      const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
      expect(output).toContain("bun test: lease wait exceeded");
      // Eight files waiting in turn would take four waits; one leaves a busy
      // machine a whole wait to start the processes.
      expect(elapsed).toBeLessThan(12_000);
      expect(fs.existsSync(marker)).toBe(false);
    } finally {
      await releases[0]!();
    }
  });
});
