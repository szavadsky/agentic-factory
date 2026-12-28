import { describe, expect, it } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  acquireLease,
  readLeaseStoreStatus,
  repoLeaseScope,
} from "../../src/core/lease-store.js";
import { TESTS_GATE_WAIT_ENV } from "../../scripts/gate-lease-env.js";
import {
  PACKAGE_ROOT,
  RUNNER,
  fixtureEnv,
  gateHolders,
  occupyGate,
  runFixtureTest,
  setupGateFixture,
  waitPreloadExit,
  writePassingTest,
  writeTestFile,
} from "../helpers/clean-env-fixture.js";
import { waitFor } from "../helpers/lease-process.js";
import { makeTmp } from "../helpers/tmp.js";

function canBwrapPidNamespace(): boolean {
  if (process.platform !== "linux" || !Bun.which("bwrap")) return false;
  const probe = spawnSync(
    "bwrap",
    ["--unshare-pid", "--dev-bind", "/", "/", "--proc", "/proc", "true"],
    { stdio: "ignore" },
  );
  return probe.status === 0;
}

describe("clean-env preload", () => {
  it("test runs do not inherit the operator's FACTORY_RUN_CONFIG", () => {
    expect(process.env.FACTORY_RUN_CONFIG).toBeUndefined();
  });

  it("isolating default lease store reads and writes from host-wide stores", async () => {
    const dir = makeTmp("clean-env-lease-");
    const hostHome = path.join(dir, "host-home");
    const hostXdgState = path.join(dir, "host-xdg-state");
    const hostHomeDb = path.join(
      hostHome,
      ".local",
      "state",
      "factory",
      "leases.sqlite",
    );
    const hostXdgDb = path.join(hostXdgState, "factory", "leases.sqlite");
    const hostEnvDb = path.join(dir, "host-env", "leases.sqlite");
    const hold = (dbPath: string, name: string) =>
      acquireLease(
        {
          semaphores: [{ name, max: 1, declaredIn: `${name}.yaml` }],
          priority: 1,
          waitLimitMs: 1_000,
        },
        { dbPath },
      );
    const hostLeases = await Promise.all([
      hold(hostHomeDb, "host-home-lease"),
      hold(hostXdgDb, "host-xdg-lease"),
      hold(hostEnvDb, "host-env-lease"),
    ]);

    const statusMod = path.resolve(PACKAGE_ROOT, "src/kernel/status.ts");
    const folderMod = path.resolve(PACKAGE_ROOT, "src/kernel/store/folder.ts");
    const leaseMod = path.resolve(PACKAGE_ROOT, "src/core/lease-store.ts");
    const testFile = writeTestFile(
      dir,
      "lease-isolation.test.ts",
      [
        'import { expect, it } from "bun:test";',
        `import { acquireLease, defaultLeaseStorePath } from ${JSON.stringify(leaseMod)};`,
        `import { collectStatus } from ${JSON.stringify(statusMod)};`,
        `import { createFolderStore } from ${JSON.stringify(folderMod)};`,
        'it("sees only its own default-store lease", async () => {',
        `  for (const db of ${JSON.stringify([hostHomeDb, hostXdgDb, hostEnvDb])}) {`,
        "    expect(defaultLeaseStorePath()).not.toBe(db);",
        "  }",
        `  const store = createFolderStore(${JSON.stringify(path.join(dir, "goal"))}, undefined, {}, undefined, ${JSON.stringify(path.join(dir, "records"))});`,
        "  await store.ensureLayout();",
        "  expect((await collectStatus({ store, flows: {} })).leases).toBeUndefined();",
        '  await using _own = await acquireLease({ semaphores: [{ name: "own-lease", max: 1, declaredIn: "suite.yaml" }], priority: 1, waitLimitMs: 1_000 });',
        "  const after = await collectStatus({ store, flows: {} });",
        "  const names = (after.leases?.holds ?? []).flatMap((h) => h.semaphores.map((s) => s.name));",
        '  expect(names).toEqual(["own-lease"]);',
        "}, 60_000);",
      ].join("\n"),
    );

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: hostHome,
      USERPROFILE: hostHome,
      XDG_STATE_HOME: hostXdgState,
      FACTORY_LEASE_DB: hostEnvDb,
    };
    delete env.FACTORY_JUNIT_PATH;
    delete env.FACTORY_FLAKE_PATH;
    delete env.FACTORY_TESTS_GATE_WAIT_SEC;

    try {
      const result = spawnSync(process.execPath, ["test", testFile], {
        cwd: PACKAGE_ROOT,
        encoding: "utf8",
        env,
        timeout: 60_000,
      });
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(0);
    } finally {
      await Promise.all(hostLeases.map((lease) => lease.release()));
    }
  });

  it("queues a raw bun test until a held tests-gate unit frees", async () => {
    const fixture = setupGateFixture({ max: 1 });
    const marker = path.join(fixture.dir, "ran.txt");
    writePassingTest(fixture.dir, "queued.test.ts", marker);
    const releases = await occupyGate(fixture, 1, 1);
    const child = spawn(process.execPath, ["test", "queued.test.ts"], {
      cwd: fixture.dir,
      env: fixtureEnv(fixture),
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    try {
      await waitFor(
        () =>
          stderr.includes("bun test: waiting for tests-gate lease")
            ? true
            : undefined,
        "waiting notice",
        20_000,
      );
      expect(fs.existsSync(marker)).toBe(false);
      await releases[0]!();
      const result = await waitPreloadExit(child);
      expect(result.code).toBe(0);
      expect(fs.readFileSync(marker, "utf8")).toBe("ran");
    } finally {
      if (child.exitCode === null) child.kill("SIGKILL");
    }
  });

  it("exits 126 naming holders when the tests-gate wait expires", async () => {
    const fixture = setupGateFixture({ max: 1 });
    const marker = path.join(fixture.dir, "ran.txt");
    writePassingTest(fixture.dir, "refused.test.ts", marker);
    const releases = await occupyGate(fixture, 1, 1);
    try {
      const result = runFixtureTest(fixture, ["refused.test.ts"], {
        [TESTS_GATE_WAIT_ENV]: "1",
      });
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(126);
      expect(result.stderr).toContain("bun test: lease wait exceeded");
      expect(result.stderr).toContain(`held by pid ${process.pid}`);
      expect(fs.existsSync(marker)).toBe(false);
    } finally {
      await releases[0]!();
    }
  });

  it("refuses a parallel raw bun test before any test runs when the wait expires", async () => {
    const fixture = setupGateFixture({ max: 1 });
    const marker = path.join(fixture.dir, "ran.txt");
    const files = ["a.test.ts", "b.test.ts"].map((name) => {
      const file = path.join(fixture.dir, name);
      fs.writeFileSync(
        file,
        [
          'import { expect, it } from "bun:test";',
          'import fs from "node:fs";',
          `it(${JSON.stringify(name)}, () => {`,
          `  fs.appendFileSync(${JSON.stringify(marker)}, ${JSON.stringify(name)} + "\\n");`,
          "  expect(true).toBe(true);",
          "});",
        ].join("\n"),
      );
      return file;
    });
    const releases = await occupyGate(fixture, 1, 1);
    try {
      const result = runFixtureTest(fixture, ["--parallel=2", ...files], {
        [TESTS_GATE_WAIT_ENV]: "1",
      });
      expect(result.error).toBeUndefined();
      expect(result.status).not.toBe(0);
      const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
      expect(output).toContain("bun test: lease wait exceeded");
      expect(output).toContain(`held by pid ${process.pid}`);
      expect(fs.existsSync(marker)).toBe(false);
    } finally {
      await releases[0]!();
    }
  });

  it("frees the unit when the invocation exits", async () => {
    const fixture = setupGateFixture({ max: 1 });
    writePassingTest(fixture.dir, "one.test.ts");
    const first = runFixtureTest(fixture, ["one.test.ts"]);
    expect(first.status).toBe(0);
    const second = runFixtureTest(fixture, ["one.test.ts"], {
      [TESTS_GATE_WAIT_ENV]: "1",
    });
    expect(second.status).toBe(0);
    expect(gateHolders(fixture.dbPath)).toEqual([]);
  });

  it("acquires nothing when already covered by an outer test lease", async () => {
    for (const coveredBy of ["ancestry", "token"] as const) {
      const fixture = setupGateFixture({ max: 1 });
      const marker = path.join(fixture.dir, "ran.txt");
      writePassingTest(fixture.dir, "covered.test.ts", marker);
      const outer = await acquireLease(
        {
          semaphores: [
            {
              name: "tests-gate",
              max: 1,
              declaredIn: fixture.configPath,
              scope: repoLeaseScope(fixture.dir),
            },
          ],
          minimum: fixture.gateMinimum,
          priority: 0,
          waitLimitMs: 5_000,
        },
        {
          dbPath: fixture.dbPath,
          inheritable: coveredBy === "ancestry",
        },
      );
      try {
        const extra: Record<string, string> =
          coveredBy === "token" ? { FACTORY_LEASE_TOKEN: outer.token } : {};
        const result = runFixtureTest(fixture, ["covered.test.ts"], {
          ...extra,
          [TESTS_GATE_WAIT_ENV]: "1",
        });
        expect(result.status).toBe(0);
        expect(fs.existsSync(marker)).toBe(true);
        const holds = gateHolders(fixture.dbPath);
        expect(holds).toHaveLength(1);
        expect(holds[0]?.ownerPid).toBe(process.pid);
      } finally {
        await outer.release();
      }
    }
  });

  it("takes the gate's semaphores with the small raw-run memory minimum", async () => {
    const fixture = setupGateFixture({ max: 1, minimum: { memoryMb: 512 } });
    const marker = path.join(fixture.dir, "ran.txt");
    writeTestFile(
      fixture.dir,
      "slow.test.ts",
      [
        'import { expect, it } from "bun:test";',
        'import fs from "node:fs";',
        'it("slow", async () => {',
        `  fs.writeFileSync(${JSON.stringify(marker)}, "ran");`,
        "  await Bun.sleep(800);",
        "  expect(true).toBe(true);",
        "});",
        "",
      ].join("\n"),
    );
    const child = spawn(process.execPath, ["test", "slow.test.ts"], {
      cwd: fixture.dir,
      env: fixtureEnv(fixture),
      stdio: ["ignore", "pipe", "pipe"],
    });
    try {
      await waitFor(
        () => {
          const holds = readLeaseStoreStatus({ dbPath: fixture.dbPath }).holds;
          return holds.length > 0 ? holds : undefined;
        },
        "raw run lease hold",
        20_000,
      );
      const holds = readLeaseStoreStatus({ dbPath: fixture.dbPath }).holds;
      expect(holds).toHaveLength(1);
      expect(holds[0]?.semaphores.map((sem) => sem.name)).toEqual([
        "tests-gate",
      ]);
      expect(holds[0]?.minimum).toEqual({ memoryMb: 384 });
      const result = await waitPreloadExit(child);
      expect(result.code).toBe(0);
      expect(fs.readFileSync(marker, "utf8")).toBe("ran");
    } finally {
      if (child.exitCode === null) child.kill("SIGKILL");
    }
  });

  it("runs without a lease when no test gate or factory config is found", () => {
    for (const options of [{ gate: false }, { config: false }]) {
      const fixture = setupGateFixture({ max: 1, ...options });
      const marker = path.join(fixture.dir, "ran.txt");
      writePassingTest(fixture.dir, "free.test.ts", marker);
      const result = runFixtureTest(fixture, ["free.test.ts"]);
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(0);
      expect(fs.existsSync(marker)).toBe(true);
      expect(fs.existsSync(fixture.dbPath)).toBe(false);
    }
  });

  it("lets a runner and its raw bun test share the runner's lease without extra units", () => {
    const fixture = setupGateFixture({ max: 1 });
    const marker = path.join(fixture.dir, "ran.txt");
    writePassingTest(fixture.dir, "green.test.ts", marker);
    const result = spawnSync(process.execPath, [RUNNER, "green.test.ts"], {
      cwd: fixture.dir,
      encoding: "utf8",
      env: fixtureEnv(fixture, { [TESTS_GATE_WAIT_ENV]: "1" }),
      timeout: 60_000,
    });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    expect(fs.existsSync(marker)).toBe(true);
    expect(gateHolders(fixture.dbPath)).toEqual([]);
  });
});

describe("clean-env preload lease lifecycle", () => {
  it.skipIf(!canBwrapPidNamespace())(
    "releases the raw-run lease when the invocation ends in a PID namespace",
    async () => {
      const fixture = setupGateFixture({ max: 1 });
      writePassingTest(fixture.dir, "ns.test.ts");
      const result = spawnSync(
        "bwrap",
        [
          "--unshare-pid",
          "--dev-bind",
          "/",
          "/",
          "--proc",
          "/proc",
          "--chdir",
          fixture.dir,
          process.execPath,
          "test",
          "ns.test.ts",
        ],
        {
          encoding: "utf8",
          env: fixtureEnv(fixture),
          timeout: 60_000,
        },
      );
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(0);
      await waitFor(
        () => (gateHolders(fixture.dbPath).length === 0 ? true : undefined),
        "PID namespace lease release",
        5_000,
      );
      const next = runFixtureTest(fixture, ["ns.test.ts"], {
        [TESTS_GATE_WAIT_ENV]: "1",
      });
      expect(next.status).toBe(0);
    },
  );

  it("resolves the factory config once per invocation and reuses it across files", () => {
    const fixture = setupGateFixture({ max: 1 });
    const marker = path.join(fixture.dir, "ran.txt");
    writeTestFile(
      fixture.dir,
      "a.test.ts",
      [
        'import { it } from "bun:test";',
        'import fs from "node:fs";',
        'it("breaks the config", () => {',
        `  fs.writeFileSync(${JSON.stringify(fixture.configPath)}, ${JSON.stringify("baseBranch: [\n")});`,
        "});",
      ].join("\n"),
    );
    writePassingTest(fixture.dir, "b.test.ts", marker);
    const result = runFixtureTest(fixture, [
      "--parallel=1",
      "a.test.ts",
      "b.test.ts",
    ]);
    expect(result.status).toBe(0);
    expect(fs.existsSync(marker)).toBe(true);
  });
});
