import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import {
  acquireLease,
  readLeaseStoreStatus,
  repoLeaseScope,
} from "../../src/core/lease-store.js";
import {
  MAX_TEST_WORKERS,
  TESTS_GATE_WAIT_ENV,
  testWorkers,
  testsGateWaitMs,
  workersPerGate,
} from "../../src/core/tests-gate.js";
import { GATE_DEADLINE_ENV } from "../../src/kernel/gates-deadline.js";
import { remainingSuiteTimeoutSec } from "../../scripts/run-tests-limit.js";
import {
  occupyGateUnits,
  setupGateAdmission,
  startRunner,
  startSuite,
} from "../helpers/gate-admission-fixture.js";
import { waitFor } from "../helpers/lease-process.js";

function parseEvents(
  log: string,
): Array<{ label: string; kind: "start" | "end"; ts: number }> {
  return fs
    .readFileSync(log, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [label, kind, ts] = line.split(":");
      return {
        label: label ?? "",
        kind: (kind ?? "start") as "start" | "end",
        ts: Number(ts ?? "0"),
      };
    });
}

function eventAt(log: string, label: string, kind: "start" | "end"): number {
  return (
    parseEvents(log).find(
      (event) => event.label === label && event.kind === kind,
    )?.ts ?? 0
  );
}

async function waitForLog(log: string, needle: string): Promise<void> {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (fs.existsSync(log) && fs.readFileSync(log, "utf8").includes(needle)) {
      return;
    }
    await Bun.sleep(20);
  }
  throw new Error(`timed out waiting for ${needle} in ${log}`);
}

describe("tests-gate admission budgets", () => {
  it("bounds the wait from FACTORY_TESTS_GATE_WAIT_SEC (600 s default), never a gate deadline", () => {
    const now = 1_700_000_000_000;
    expect(testsGateWaitMs({})).toBe(600_000);
    expect(testsGateWaitMs({ [TESTS_GATE_WAIT_ENV]: "12" })).toBe(12_000);
    expect(
      testsGateWaitMs({
        [TESTS_GATE_WAIT_ENV]: "12",
        [GATE_DEADLINE_ENV]: String(now + 900_000),
      }),
    ).toBe(12_000);
    expect(testsGateWaitMs({ [GATE_DEADLINE_ENV]: String(now + 1) })).toBe(
      600_000,
    );
    for (const raw of ["", "abc", "0", "-10"]) {
      expect(
        testsGateWaitMs({
          [TESTS_GATE_WAIT_ENV]: raw,
          [GATE_DEADLINE_ENV]: String(now + 900_000),
        }),
      ).toBe(600_000);
    }
  });

  it("clamps the suite timeout to the remaining gate wall", () => {
    const now = 1_700_000_000_000;
    const at = (offsetMs: number) => String(now + offsetMs);
    expect(remainingSuiteTimeoutSec(900, {}, now)).toBe(900);
    expect(
      remainingSuiteTimeoutSec(900, { [GATE_DEADLINE_ENV]: at(342_000) }, now),
    ).toBe(342);
    expect(
      remainingSuiteTimeoutSec(300, { [GATE_DEADLINE_ENV]: at(700_000) }, now),
    ).toBe(300);
    expect(
      remainingSuiteTimeoutSec(
        0.001,
        { [GATE_DEADLINE_ENV]: at(-60_000) },
        now,
      ),
    ).toBe(0.001);
    for (const raw of ["", "abc", "0", "-10"]) {
      expect(
        remainingSuiteTimeoutSec(900, { [GATE_DEADLINE_ENV]: raw }, now),
      ).toBe(900);
    }
  });

  it("caps each holder at MAX_TEST_WORKERS and floor(cpus / tests-gate max), letting the exported share only lower it", () => {
    expect(MAX_TEST_WORKERS).toBe(6);
    expect(workersPerGate(8, 2)).toBe(4);
    expect(workersPerGate(1, 4)).toBe(1);
    expect(testWorkers({}, 2, 12)).toBe(6);
    expect(testWorkers({}, 2, 8)).toBe(4);
    expect(testWorkers({}, 1, 8)).toBe(6);
    expect(testWorkers({ FACTORY_GATE_CPUS: "3" }, 2, 16)).toBe(3);
    expect(testWorkers({ FACTORY_GATE_CPUS: "99" }, 2, 12)).toBe(6);
    expect(testWorkers({ FACTORY_GATE_CPUS: "0" }, 2, 10)).toBe(5);
  });
});

describe("tests-gate lease admission", () => {
  it("serializes two slow suites on max 2 while a fast run proceeds alongside", async () => {
    const fixture = setupGateAdmission();
    const slowA = startSuite(fixture, "kernel-contracts", {
      SHIM_LABEL: "slowA",
      SHIM_SLEEP_MS: "4000",
    });
    await waitForLog(fixture.log, "slowA:start:");
    const slowB = startSuite(fixture, "cli-tooling", {
      SHIM_LABEL: "slowB",
      SHIM_SLEEP_MS: "500",
    });
    await waitFor(
      () =>
        readLeaseStoreStatus({ dbPath: fixture.dbPath }).waiting.some(
          (row) =>
            row.ownerPid === slowB.pid &&
            row.semaphores.some((sem) => sem.name === "tests-gate-slow"),
        )
          ? true
          : undefined,
      "slowB waiting on the slow lane",
      20_000,
    );
    const queued = readLeaseStoreStatus({ dbPath: fixture.dbPath });
    const heldGateOwners = queued.holds
      .filter((hold) =>
        hold.semaphores.some((sem) => sem.name === "tests-gate"),
      )
      .map((hold) => hold.ownerPid);
    expect(heldGateOwners).toEqual([slowA.pid]);
    expect(
      queued.waiting.filter((row) => row.ownerPid === slowB.pid),
    ).toHaveLength(1);

    const fast = startSuite(fixture, "fast", {
      SHIM_LABEL: "fast",
      SHIM_SLEEP_MS: "500",
    });
    const [resA, resB, resF] = await Promise.all([
      slowA.done,
      slowB.done,
      fast.done,
    ]);
    expect(resA.code).toBe(0);
    expect(resB.code).toBe(0);
    expect(resF.code).toBe(0);

    // Fast ran inside slowA's window while slowB waited for slowA to finish.
    expect(eventAt(fixture.log, "fast", "end")).toBeLessThan(
      eventAt(fixture.log, "slowA", "end"),
    );
    expect(eventAt(fixture.log, "slowB", "start")).toBeGreaterThanOrEqual(
      eventAt(fixture.log, "slowA", "end"),
    );
    const status = readLeaseStoreStatus({ dbPath: fixture.dbPath });
    expect(status.holds).toEqual([]);
    expect(status.waiting).toEqual([]);
  }, 60_000);

  it("a slow suite queued for tests-gate holds only the slow lane, no tests-gate unit", async () => {
    const fixture = setupGateAdmission();
    const releases = await occupyGateUnits(fixture, "tests-gate", 2, 2);
    try {
      const slow = startSuite(fixture, "kernel-contracts", {
        SHIM_LABEL: "slowQueued",
        SHIM_SLEEP_MS: "200",
      });
      await waitFor(
        () =>
          readLeaseStoreStatus({ dbPath: fixture.dbPath }).waiting.some(
            (row) =>
              row.ownerPid === slow.pid &&
              row.semaphores.some((sem) => sem.name === "tests-gate"),
          )
            ? true
            : undefined,
        "slow suite waiting for tests-gate",
        20_000,
      );
      const status = readLeaseStoreStatus({ dbPath: fixture.dbPath });
      const gateHolds = status.holds.filter((hold) =>
        hold.semaphores.some((sem) => sem.name === "tests-gate"),
      );
      expect(gateHolds).toHaveLength(2);
      expect(gateHolds.every((hold) => hold.ownerPid !== slow.pid)).toBe(true);
      expect(
        status.holds.some(
          (hold) =>
            hold.ownerPid === slow.pid &&
            hold.semaphores.some((sem) => sem.name === "tests-gate-slow"),
        ),
      ).toBe(true);

      await releases[0]!();
      const result = await slow.done;
      expect(result.code).toBe(0);
    } finally {
      await releases[1]!();
    }
    expect(readLeaseStoreStatus({ dbPath: fixture.dbPath }).holds).toEqual([]);
  }, 60_000);

  it("a slow suite waiting on the slow lane holds no tests-gate unit", async () => {
    const fixture = setupGateAdmission();
    const [releaseSlow] = await occupyGateUnits(
      fixture,
      "tests-gate-slow",
      1,
      1,
    );
    try {
      const slow = startSuite(fixture, "kernel-contracts", {
        SHIM_LABEL: "slowWaitSlow",
        SHIM_SLEEP_MS: "200",
      });
      await waitFor(
        () =>
          readLeaseStoreStatus({ dbPath: fixture.dbPath }).waiting.some(
            (row) =>
              row.ownerPid === slow.pid &&
              row.semaphores.some((sem) => sem.name === "tests-gate-slow"),
          )
            ? true
            : undefined,
        "slow suite waiting on the slow lane",
        20_000,
      );
      const status = readLeaseStoreStatus({ dbPath: fixture.dbPath });
      expect(status.holds.some((hold) => hold.ownerPid === slow.pid)).toBe(
        false,
      );
      expect(
        status.holds.some((hold) =>
          hold.semaphores.some((sem) => sem.name === "tests-gate"),
        ),
      ).toBe(false);
      await releaseSlow!();
      const result = await slow.done;
      expect(result.code).toBe(0);
    } finally {
      await releaseSlow!();
    }
  }, 60_000);

  it("a covered slow run skips the slow lane", async () => {
    const fixture = setupGateAdmission();
    const [releaseSlow] = await occupyGateUnits(
      fixture,
      "tests-gate-slow",
      1,
      1,
    );
    const outer = await acquireLease(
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
        waitLimitMs: 5_000,
      },
      { dbPath: fixture.dbPath, inheritable: true },
    );
    try {
      const covered = startSuite(fixture, "kernel-contracts", {
        SHIM_LABEL: "coveredSlow",
        SHIM_SLEEP_MS: "200",
        FACTORY_TESTS_GATE_WAIT_SEC: "1",
      });
      const res = await covered.done;
      expect(res.code).toBe(0);
      const status = readLeaseStoreStatus({ dbPath: fixture.dbPath });
      expect(status.holds.every((hold) => hold.ownerPid === process.pid)).toBe(
        true,
      );

      // Without the covering outer lease, the held slow lane times out.
      await outer.release();
      const blocked = startSuite(fixture, "kernel-contracts", {
        SHIM_LABEL: "blockedSlow",
        SHIM_SLEEP_MS: "200",
        FACTORY_TESTS_GATE_WAIT_SEC: "0.5",
      });
      const blockedRes = await blocked.done;
      expect(blockedRes.code).toBe(126);
      expect(blockedRes.stderr).toContain("tests gate: lease wait exceeded:");
    } finally {
      await releaseSlow!();
    }
  }, 60_000);

  it("skips the slow lane when tests-gate max is 1", async () => {
    const fixture = setupGateAdmission({ max: 1 });
    const [releaseSlow] = await occupyGateUnits(
      fixture,
      "tests-gate-slow",
      1,
      1,
    );
    try {
      const res = await startSuite(fixture, "kernel-contracts", {
        SHIM_LABEL: "singleLane",
        SHIM_SLEEP_MS: "200",
        FACTORY_TESTS_GATE_WAIT_SEC: "0.5",
      }).done;
      expect(res.code).toBe(0);
      expect(fs.readFileSync(fixture.log, "utf8")).toContain(
        "singleLane:start:",
      );
    } finally {
      await releaseSlow!();
    }
  }, 60_000);

  it("claims a free tests-gate unit under a tight gate deadline", async () => {
    const fixture = setupGateAdmission();
    const res = await startRunner(fixture, ["green.test.ts"], {
      SHIM_LABEL: "tightFree",
      SHIM_SLEEP_MS: "200",
      [GATE_DEADLINE_ENV]: String(Date.now() + 60_000),
    }).done;
    expect(res.code).toBe(0);
    expect(fs.existsSync(fixture.log)).toBe(true);
  }, 60_000);
});
