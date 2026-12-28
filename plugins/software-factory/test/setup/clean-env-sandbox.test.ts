import { describe, expect, it } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { readLeaseStoreStatus } from "../../src/core/lease-store.js";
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

function canBwrapPidNamespace(): boolean {
  if (process.platform !== "linux" || !Bun.which("bwrap")) return false;
  const probe = spawnSync(
    "bwrap",
    [
      "--unshare-all",
      "--share-net",
      "--dev-bind",
      "/",
      "/",
      "--proc",
      "/proc",
      "--die-with-parent",
      "true",
    ],
    { stdio: "ignore" },
  );
  return probe.status === 0;
}

const SANDBOX_HEARTBEAT_MS = "400";
const BWRAP = Bun.which("bwrap");
function sandboxArgs(fixture: { dir: string }, args: string[]): string[] {
  return [
    "--unshare-all",
    "--share-net",
    "--dev-bind",
    "/",
    "/",
    "--proc",
    "/proc",
    "--die-with-parent",
    "--chdir",
    fixture.dir,
    ...args,
  ];
}
function sandboxEnv(
  fixture: ReturnType<typeof setupGateFixture>,
  extra: Record<string, string> = {},
): NodeJS.ProcessEnv {
  return fixtureEnv(fixture, {
    [TESTS_GATE_HEARTBEAT_ENV]: SANDBOX_HEARTBEAT_MS,
    ...extra,
  });
}
async function waitForGateCapacity(
  dbPath: string,
  timeoutMs = 10_000,
): Promise<void> {
  await waitFor(
    () => (gateHolders(dbPath).length === 0 ? true : undefined),
    "gate capacity freed after expiry",
    timeoutMs,
  );
}

describe("clean-env preload sandbox lifecycle", () => {
  it.skipIf(!canBwrapPidNamespace())(
    "frees the raw-run lease after a sandboxed run exits",
    async () => {
      const fixture = setupGateFixture({ max: 1 });
      writePassingTest(fixture.dir, "ns.test.ts");
      const result = spawnSync(
        BWRAP!,
        sandboxArgs(fixture, [process.execPath, "test", "ns.test.ts"]),
        {
          encoding: "utf8",
          env: fixtureEnv(fixture),
          timeout: 60_000,
        },
      );
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(0);
      await waitForGateCapacity(fixture.dbPath, 3_000);
      const next = runFixtureTest(fixture, ["ns.test.ts"], {
        [TESTS_GATE_WAIT_ENV]: "2",
      });
      expect(next.status).toBe(0);
    },
  );

  it.skipIf(!canBwrapPidNamespace())(
    "keeps the lease while a pid-1 sandboxed run lives and frees it at expiry",
    async () => {
      const fixture = setupGateFixture({ max: 1 });
      const markers = ["a", "b"].map((name) => {
        const marker = path.join(fixture.dir, `${name}-ran.txt`);
        writeTestFile(
          fixture.dir,
          `${name}.test.ts`,
          [
            'import { expect, it } from "bun:test";',
            'import fs from "node:fs";',
            `it("slow ${name}", async () => {`,
            `  fs.writeFileSync(${JSON.stringify(marker)}, "ran");`,
            "  await Bun.sleep(900);",
            "  expect(true).toBe(true);",
            "}, 60_000);",
            "",
          ].join("\n"),
        );
        return marker;
      });
      const child = spawn(
        BWRAP!,
        sandboxArgs(fixture, [
          "--as-pid-1",
          process.execPath,
          "test",
          "--parallel=2",
          "a.test.ts",
          "b.test.ts",
        ]),
        {
          cwd: fixture.dir,
          env: sandboxEnv(fixture, { [TESTS_GATE_WAIT_ENV]: "0.5" }),
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      const resultPromise = waitPreloadExit(child);
      try {
        await waitFor(
          () =>
            markers.every((marker) => fs.existsSync(marker)) ? true : undefined,
          "pid-1 parallel sandboxed tests running",
          20_000,
        );
        await Bun.sleep(500);
        const holds = gateHolders(fixture.dbPath);
        expect(holds).toHaveLength(1);
        expect(holds[0]?.ownerPid).toBe(1);
        const result = await resultPromise;
        expect(result.code).toBe(0);
      } finally {
        if (child.exitCode === null) child.kill("SIGKILL");
      }
      await waitForGateCapacity(fixture.dbPath);
      const next = runFixtureTest(fixture, ["a.test.ts"], {
        [TESTS_GATE_WAIT_ENV]: "2",
      });
      expect(next.status).toBe(0);
    },
  );

  it.skipIf(!canBwrapPidNamespace())(
    "frees the raw-run lease after a sandboxed run is killed",
    async () => {
      const fixture = setupGateFixture({ max: 1 });
      const marker = path.join(fixture.dir, "ran.txt");
      writeTestFile(
        fixture.dir,
        "hang.test.ts",
        [
          'import { it } from "bun:test";',
          'import fs from "node:fs";',
          'it("hangs", async () => {',
          `  fs.writeFileSync(${JSON.stringify(marker)}, "ran");`,
          "  await Bun.sleep(60_000);",
          "}, 120_000);",
          "",
        ].join("\n"),
      );
      writePassingTest(fixture.dir, "after.test.ts");
      const child = spawn(
        BWRAP!,
        sandboxArgs(fixture, [process.execPath, "test", "hang.test.ts"]),
        {
          cwd: fixture.dir,
          env: fixtureEnv(fixture),
          detached: true,
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      let telemetry = "";
      child.stdout?.on("data", (chunk: Buffer) => {
        telemetry += chunk.toString();
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        telemetry += chunk.toString();
      });
      let closed = false;
      const onClose = new Promise<void>((resolve) => {
        child.once("close", () => {
          closed = true;
          resolve();
        });
      });
      try {
        await waitFor(
          () =>
            readLeaseStoreStatus({ dbPath: fixture.dbPath }).holds.length === 1
              ? true
              : undefined,
          "sandboxed run lease hold",
          20_000,
        );
        process.kill(-child.pid!, "SIGKILL");
        await onClose;
        expect(telemetry).toBeDefined();
      } finally {
        if (!closed) {
          try {
            process.kill(-child.pid!, "SIGKILL");
          } catch {
            // already gone
          }
          await onClose;
        }
      }
      await waitForGateCapacity(fixture.dbPath, 3_000);
      const next = runFixtureTest(fixture, ["after.test.ts"], {
        [TESTS_GATE_WAIT_ENV]: "2",
      });
      expect(next.status).toBe(0);
    },
  );

  it.skipIf(!canBwrapPidNamespace())(
    "expires a sandboxed waiter killed before the gate frees",
    async () => {
      const fixture = setupGateFixture({ max: 1 });
      writePassingTest(fixture.dir, "queued.test.ts");
      const releases = await occupyGate(fixture, 1, 1);
      let released = false;
      const child = spawn(
        BWRAP!,
        sandboxArgs(fixture, [process.execPath, "test", "queued.test.ts"]),
        {
          cwd: fixture.dir,
          env: sandboxEnv(fixture, { [TESTS_GATE_WAIT_ENV]: "30" }),
          detached: true,
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      let telemetry = "";
      child.stdout?.on("data", (chunk: Buffer) => {
        telemetry += chunk.toString();
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        telemetry += chunk.toString();
      });
      let closed = false;
      const onClose = new Promise<void>((resolve) => {
        child.once("close", () => {
          closed = true;
          resolve();
        });
      });
      try {
        await waitFor(
          () =>
            readLeaseStoreStatus({ dbPath: fixture.dbPath }).waiting.some((w) =>
              w.semaphores.some((s) => s.name === "tests-gate"),
            )
              ? true
              : undefined,
          "sandboxed waiter registered",
          20_000,
        );
        process.kill(-child.pid!, "SIGKILL");
        await onClose;
        expect(telemetry).toBeDefined();
        await waitFor(
          () =>
            readLeaseStoreStatus({ dbPath: fixture.dbPath }).waiting.filter(
              (w) => w.semaphores.some((s) => s.name === "tests-gate"),
            ).length === 0
              ? true
              : undefined,
          "sandboxed waiter expired",
          10_000,
        );
        await releases[0]!();
        released = true;
        const next = runFixtureTest(fixture, ["queued.test.ts"], {
          [TESTS_GATE_WAIT_ENV]: "2",
        });
        expect(next.status).toBe(0);
      } finally {
        if (!closed) {
          try {
            process.kill(-child.pid!, "SIGKILL");
          } catch {
            // already gone
          }
          await onClose;
        }
        if (!released) await releases[0]!();
      }
    },
  );

  it.skipIf(!canBwrapPidNamespace())(
    "frees the raw-run lease after a parallel multi-file sandboxed run",
    async () => {
      const fixture = setupGateFixture({ max: 1 });
      writePassingTest(fixture.dir, "a.test.ts");
      writePassingTest(fixture.dir, "b.test.ts");
      const result = spawnSync(
        BWRAP!,
        sandboxArgs(fixture, [
          process.execPath,
          "test",
          "--parallel=2",
          "a.test.ts",
          "b.test.ts",
        ]),
        {
          encoding: "utf8",
          env: fixtureEnv(fixture),
          timeout: 60_000,
        },
      );
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(0);
      await waitForGateCapacity(fixture.dbPath, 3_000);
      const next = runFixtureTest(fixture, ["a.test.ts"], {
        [TESTS_GATE_WAIT_ENV]: "2",
      });
      expect(next.status).toBe(0);
    },
  );
});
