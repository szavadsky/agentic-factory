import { describe, expect, it } from "bun:test";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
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

  it("exits 126 as infra when the admission lease row is lost", async () => {
    const fixture = setupGateFixture({ max: 1 });
    writeTestFile(
      fixture.dir,
      "slow-lost.test.ts",
      [
        'import { expect, it } from "bun:test";',
        'it("slow", async () => {',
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
      const holds = await waitFor(
        () => {
          const status = readLeaseStoreStatus({ dbPath: fixture.dbPath });
          return status.holds.length === 1 ? status.holds : undefined;
        },
        "raw run lease hold",
        20_000,
      );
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
