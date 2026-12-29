import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { readLeaseStoreStatus } from "../../src/core/lease-store.js";
import { TESTS_GATE_REFUSAL_KIND } from "../../scripts/gate-lease-env.js";
import { GATE_DEADLINE_ENV } from "../../src/kernel/gates-deadline.js";
import { gateRefusalHolders } from "../../scripts/run-tests-cached-core.js";
import {
  occupyGateUnits,
  setupGateAdmission,
  startRunner,
} from "../helpers/gate-admission-fixture.js";
import { waitFor } from "../helpers/lease-process.js";

describe("test gate admission waits", () => {
  it("records the queue wait and runs once a gate unit frees", async () => {
    const fixture = setupGateAdmission();
    const waitsPath = path.join(fixture.dir, "waits.jsonl");
    const releases = await occupyGateUnits(fixture, 2, 2);
    try {
      const run = startRunner(fixture, ["green.test.ts"], {
        SHIM_LABEL: "deadlineWait",
        SHIM_SLEEP_MS: "200",
        FACTORY_TESTS_GATE_WAIT_SEC: "5",
        [GATE_DEADLINE_ENV]: String(Date.now() + 60_000),
        FACTORY_RUN_WAITS_PATH: waitsPath,
      });
      await waitFor(
        () =>
          readLeaseStoreStatus({ dbPath: fixture.dbPath }).waiting.some(
            (row) =>
              row.ownerPid === run.pid &&
              row.semaphores.some((sem) => sem.name === "tests-gate"),
          )
            ? true
            : undefined,
        "runner waiting on tests-gate",
        20_000,
      );
      await waitFor(
        () =>
          fs.existsSync(waitsPath) &&
          fs.readFileSync(waitsPath, "utf8").includes('"phase":"start"')
            ? true
            : undefined,
        "recorded run wait",
        20_000,
      );
      await releases[0]!();
      const result = await run.done;
      expect(result.code).toBe(0);
      expect(fs.readFileSync(fixture.log, "utf8")).toContain(
        "deadlineWait:start:",
      );
    } finally {
      await Promise.all(releases.map((release) => release()));
    }
  }, 60_000);

  it("records refusal holders and exits 126 when the gate wait expires", async () => {
    const fixture = setupGateAdmission();
    const record = path.join(fixture.dir, "refusal.json");
    const releases = await occupyGateUnits(fixture, 2, 2);
    try {
      const started = Date.now();
      const run = startRunner(fixture, ["green.test.ts"], {
        SHIM_LABEL: "tightDeadline",
        FACTORY_TESTS_GATE_WAIT_SEC: "1",
        FACTORY_TESTS_GATE_REFUSAL_PATH: record,
        [GATE_DEADLINE_ENV]: String(Date.now() + 60_000),
      });
      const res = await run.done;
      expect(res.code).toBe(126);
      expect(Date.now() - started).toBeGreaterThanOrEqual(900);
      expect(res.stderr).toContain("tests gate: lease wait exceeded:");
      const holders = gateRefusalHolders(fs.readFileSync(record, "utf8"));
      expect(holders).toHaveLength(2);
      const parsed = JSON.parse(fs.readFileSync(record, "utf8")) as {
        kind: string;
        timeoutMs: number;
      };
      expect(parsed.kind).toBe(TESTS_GATE_REFUSAL_KIND);
      expect(parsed.timeoutMs).toBe(1000);
      expect(fs.existsSync(fixture.log)).toBe(false);
    } finally {
      await Promise.all(releases.map((release) => release()));
    }
  }, 60_000);
});
