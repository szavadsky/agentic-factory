import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  readLeaseStoreStatus,
  releaseLeaseById,
} from "../../src/core/lease-store.js";
import { hostOs } from "../../src/core/os/index.js";
import {
  TESTS_GATE_HEARTBEAT_ENV,
  TESTS_GATE_REFUSAL_PATH_ENV,
  TESTS_GATE_WAIT_ENV,
} from "../../scripts/gate-lease-env.js";
import {
  setupGateAdmission,
  startRunner,
} from "../helpers/gate-admission-fixture.js";
import { waitFor } from "../helpers/lease-process.js";

describe("tests gate runner lease loss", () => {
  it("aborts and reaps the child group before exiting 126", async () => {
    const fixture = setupGateAdmission({ max: 1 });
    const childLog = path.join(fixture.dir, "child-ticks");
    const refusal = path.join(fixture.dir, "refusal.json");
    const run = startRunner(fixture, ["green.test.ts"], {
      SHIM_LABEL: "lost",
      SHIM_SLEEP_MS: "60000",
      SHIM_CHILD_FILE: childLog,
      [TESTS_GATE_HEARTBEAT_ENV]: "100",
      [TESTS_GATE_REFUSAL_PATH_ENV]: refusal,
      [TESTS_GATE_WAIT_ENV]: "5",
    });
    let childPid: number | undefined;
    try {
      await waitFor(
        () => {
          if (!fs.existsSync(`${childLog}.pid`) || !fs.existsSync(childLog)) {
            return undefined;
          }
          const holds = readLeaseStoreStatus({ dbPath: fixture.dbPath }).holds;
          return holds.some(
            (hold) =>
              hold.ownerPid === run.pid &&
              hold.semaphores.some((sem) => sem.name === "tests-gate"),
          )
            ? true
            : undefined;
        },
        "runner lease and live child group",
        20_000,
      );
      childPid = Number(fs.readFileSync(`${childLog}.pid`, "utf8"));
      expect(Number.isInteger(childPid)).toBe(true);
      const holds = readLeaseStoreStatus({ dbPath: fixture.dbPath }).holds;
      expect(holds).toHaveLength(1);
      expect(releaseLeaseById(holds[0]!.id, { dbPath: fixture.dbPath })).toBe(
        true,
      );
      const result = await run.done;
      expect(result.code).toBe(126);
      expect(result.stderr).toContain("lost");
      await waitFor(
        () => (!hostOs().isProcessAlive(childPid!) ? true : undefined),
        "child group member reaped",
        5_000,
      );
      const size = fs.statSync(childLog).size;
      await Bun.sleep(150);
      expect(fs.statSync(childLog).size).toBe(size);
      expect(fs.existsSync(refusal)).toBe(true);
      const record = JSON.parse(fs.readFileSync(refusal, "utf8")) as {
        detail?: string;
      };
      expect(record.detail).toContain("lost");
    } finally {
      if (run.child.exitCode === null) run.child.kill("SIGKILL");
      if (childPid !== undefined && hostOs().isProcessAlive(childPid)) {
        try {
          process.kill(childPid, "SIGKILL");
        } catch {
          // Already gone.
        }
      }
    }
  }, 60_000);
});
