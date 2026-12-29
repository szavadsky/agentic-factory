import { describe, expect, it } from "bun:test";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  acquireLease,
  readLeaseStoreStatus,
  releaseLeaseById,
} from "../../src/core/lease-store.js";
import { hostOs } from "../../src/core/os/index.js";
import {
  TESTS_GATE_HEARTBEAT_ENV,
  TESTS_GATE_WAIT_ENV,
} from "../../scripts/gate-lease-env.js";
import {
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
import { rawStateDirectory } from "./raw-run-state.js";

function rawGateFiles(rootDir: string): string[] {
  const matches: string[] = [];
  for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
    const entryPath = path.join(rootDir, entry.name);
    if (entry.isDirectory()) {
      matches.push(...rawGateFiles(entryPath));
    } else if (entry.isFile() && entry.name.startsWith("factory-raw-gate-")) {
      matches.push(entryPath);
    }
  }
  return matches;
}

describe("clean-env invocation state", () => {
  it("removes its invocation state files at run end and sweeps dead owners", async () => {
    const fixture = setupGateFixture({ max: 1 });
    const tempRoot = path.join(fixture.dir, "tmp");
    fs.mkdirSync(tempRoot, { recursive: true });
    const stateDir = rawStateDirectory(tempRoot);
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    const host = hostOs();
    const deadOwner = {
      pid: 2_147_000_000,
      startTime: "dead-start",
      pidNs: host.pidNamespace?.() ?? "",
      bootId: host.bootId() ?? "",
    };
    const staleRequest = path.join(
      stateDir,
      "factory-raw-gate-dead.request.json",
    );
    const staleRefused = path.join(
      stateDir,
      "factory-raw-gate-dead.refused.json",
    );
    fs.writeFileSync(
      staleRequest,
      JSON.stringify({ version: 1, request: null, owner: deadOwner }),
    );
    fs.writeFileSync(
      staleRefused,
      JSON.stringify({ line: "stale refusal", owner: deadOwner }),
    );
    writePassingTest(fixture.dir, "state.test.ts");
    const result = runFixtureTest(fixture, ["state.test.ts"], {
      TMPDIR: tempRoot,
    });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    expect(fs.existsSync(staleRequest)).toBe(false);
    expect(fs.existsSync(staleRefused)).toBe(false);
    expect(rawGateFiles(tempRoot)).toEqual([]);
    expect(
      fs.existsSync(stateDir)
        ? fs
            .readdirSync(stateDir)
            .filter(
              (name) =>
                name.endsWith(".request.json") ||
                name.endsWith(".refused.json"),
            )
        : [],
    ).toEqual([]);
    expect(gateHolders(fixture.dbPath)).toEqual([]);
  });

  it("removes its invocation state files when a raw run is refused", async () => {
    const fixture = setupGateFixture({ max: 1 });
    const tempRoot = path.join(fixture.dir, "tmp");
    fs.mkdirSync(tempRoot, { recursive: true });
    writePassingTest(fixture.dir, "refused-state.test.ts");
    const releases = await occupyGate(fixture, 1, 1);
    try {
      const result = runFixtureTest(fixture, ["refused-state.test.ts"], {
        TMPDIR: tempRoot,
        [TESTS_GATE_WAIT_ENV]: "0.4",
      });
      expect(result.status).toBe(126);
    } finally {
      await releases[0]!();
    }
    expect(rawGateFiles(tempRoot)).toEqual([]);
  });

  it("admits a raw run against the caller's run config", async () => {
    const fixture = setupGateFixture();
    // The gate names a semaphore only the selected run config declares.
    fs.writeFileSync(
      fixture.configPath,
      "baseBranch: main\ngates:\n  - id: tests\n    command: bun test\n    semaphores: [operator-gate]\n",
    );
    const runConfig = path.join(fixture.dir, "operator.yaml");
    fs.writeFileSync(
      runConfig,
      "semaphores:\n  - name: operator-gate\n    max: 1\n",
    );
    writePassingTest(fixture.dir, "raw.test.ts");
    const hold = await acquireLease(
      {
        semaphores: [{ name: "operator-gate", max: 1, declaredIn: runConfig }],
        priority: 0,
        waitLimitMs: 1_000,
      },
      { dbPath: fixture.dbPath },
    );
    try {
      const result = runFixtureTest(fixture, ["raw.test.ts"], {
        FACTORY_RUN_CONFIG: runConfig,
        [TESTS_GATE_WAIT_ENV]: "0.4",
      });
      expect(result.status).toBe(126);
      expect(result.stderr).toContain("lease wait exceeded");
    } finally {
      await hold.release();
    }
  });

  it("runs an ungated checkout although its state path is rejected", () => {
    const fixture = setupGateFixture({ gate: false });
    const tempRoot = path.join(fixture.dir, "tmp");
    fs.mkdirSync(tempRoot);
    // A regular file where the per-user state directory goes.
    fs.writeFileSync(rawStateDirectory(tempRoot), "");
    writePassingTest(fixture.dir, "raw.test.ts");
    const result = runFixtureTest(fixture, ["raw.test.ts"], {
      TMPDIR: tempRoot,
    });
    expect(result.status).toBe(0);
  });

  it("exits 126 as infra when the admission lease row is lost", async () => {
    const fixture = setupGateFixture({ max: 1 });
    writeTestFile(
      fixture.dir,
      "slow-lost.test.ts",
      [
        'import { expect, it } from "bun:test";',
        'import fs from "node:fs";',
        'it("slow", async () => {',
        '  fs.writeFileSync("running", "");',
        "  await Bun.sleep(3000);",
        "  expect(true).toBe(true);",
        "}, 60_000);",
        "",
      ].join("\n"),
    );
    const child = spawn(process.execPath, ["test", "slow-lost.test.ts"], {
      cwd: fixture.dir,
      env: fixtureEnv(fixture, { [TESTS_GATE_HEARTBEAT_ENV]: "200" }),
      stdio: ["ignore", "pipe", "pipe"],
    });
    const resultPromise = waitPreloadExit(child);
    try {
      // Lost mid-run: the test file runs only once admission handed out the row.
      await waitFor(
        () =>
          fs.existsSync(path.join(fixture.dir, "running")) ? true : undefined,
        "admitted test run",
        20_000,
      );
      const holds = readLeaseStoreStatus({ dbPath: fixture.dbPath }).holds;
      expect(releaseLeaseById(holds[0]!.id, { dbPath: fixture.dbPath })).toBe(
        true,
      );
      const result = await resultPromise;
      expect(result.code).toBe(126);
      expect(result.stderr).toContain("bun test: lease lost");
    } finally {
      if (child.exitCode === null) child.kill("SIGKILL");
    }
  }, 60_000);
});
