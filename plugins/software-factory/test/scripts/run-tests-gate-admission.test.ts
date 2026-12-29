import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  acquireLease,
  readLeaseStoreStatus,
  repoLeaseScope,
} from "../../src/core/lease-store.js";
import { DEFAULT_GATE_LEASE_WAIT_MS } from "../../src/core/test-workers.js";
import { readMachineCapacity } from "../../src/core/lease-resources.js";
import {
  GATE_CPUS_ENV,
  MAX_TEST_WORKERS,
  testWorkers,
} from "../../src/core/test-workers.js";
import { GATE_DEADLINE_ENV } from "../../src/kernel/gates-deadline.js";
import {
  TESTS_GATE_REFUSAL_PATH_ENV,
  TESTS_GATE_WAIT_ENV,
  testsGateWaitMs,
} from "../../scripts/gate-lease-env.js";
import { remainingSuiteTimeoutSec } from "../../scripts/run-tests-limit.js";
import {
  occupyGateUnits,
  setupGateAdmission,
  startRunner,
  type GateAdmissionFixture,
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

function gateHolds(fixture: GateAdmissionFixture) {
  return readLeaseStoreStatus({ dbPath: fixture.dbPath }).holds.filter((hold) =>
    hold.semaphores.some((sem) => sem.name === "tests-gate"),
  );
}

describe("test gate admission budgets", () => {
  it("bounds the wait by the env override, then the gate config, then the shared default", () => {
    const now = 1_700_000_000_000;
    const config = { waitMs: 90_000 };
    expect(testsGateWaitMs({})).toBe(DEFAULT_GATE_LEASE_WAIT_MS);
    expect(testsGateWaitMs({}, config)).toBe(90_000);
    expect(testsGateWaitMs({ [TESTS_GATE_WAIT_ENV]: "12" }, config)).toBe(
      12_000,
    );
    expect(
      testsGateWaitMs({
        [TESTS_GATE_WAIT_ENV]: "12",
        [GATE_DEADLINE_ENV]: String(now + 900_000),
      }),
    ).toBe(12_000);
    expect(testsGateWaitMs({ [GATE_DEADLINE_ENV]: String(now + 1) })).toBe(
      DEFAULT_GATE_LEASE_WAIT_MS,
    );
    for (const raw of ["", "abc", "0", "-10"]) {
      expect(
        testsGateWaitMs({
          [TESTS_GATE_WAIT_ENV]: raw,
          [GATE_DEADLINE_ENV]: String(now + 900_000),
        }),
      ).toBe(DEFAULT_GATE_LEASE_WAIT_MS);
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

  it("caps workers at MAX_TEST_WORKERS with a floor of two and lets FACTORY_GATE_CPUS lower it", () => {
    expect(MAX_TEST_WORKERS).toBe(6);
    expect(testWorkers({}, 2)).toBe(2);
    expect(testWorkers({}, 4)).toBe(2);
    expect(testWorkers({}, 8)).toBe(4);
    expect(testWorkers({}, 12)).toBe(6);
    expect(testWorkers({}, 40)).toBe(6);
    expect(testWorkers({ [GATE_CPUS_ENV]: "3" }, 16)).toBe(3);
    expect(testWorkers({ [GATE_CPUS_ENV]: "99" }, 12)).toBe(6);
    expect(testWorkers({ [GATE_CPUS_ENV]: "1" }, 12)).toBe(2);
    expect(testWorkers({ [GATE_CPUS_ENV]: "0" }, 10)).toBe(5);
  });
});

describe("test gate lease admission", () => {
  it("takes the configured test gate lease with its minimum", async () => {
    const fixture = setupGateAdmission({
      max: 2,
      minimum: { memoryMb: 512 },
    });
    const run = startRunner(fixture, ["green.test.ts"], {
      SHIM_LABEL: "leased",
      SHIM_SLEEP_MS: "800",
    });
    try {
      await waitFor(
        () => {
          const hold = gateHolds(fixture).find(
            (candidate) => candidate.ownerPid === run.pid,
          );
          return hold ?? undefined;
        },
        "runner holding tests-gate",
        20_000,
      );
      const hold = gateHolds(fixture).find(
        (candidate) => candidate.ownerPid === run.pid,
      );
      expect(hold?.semaphores.map((sem) => sem.name)).toEqual(["tests-gate"]);
      expect(hold?.minimum).toEqual({ memoryMb: 512 });
      const result = await run.done;
      expect(result.code).toBe(0);
      await waitFor(
        () => (gateHolds(fixture).length === 0 ? true : undefined),
        "runner lease released",
        20_000,
      );
    } finally {
      if (run.child.exitCode === null) run.child.kill("SIGKILL");
    }
  }, 60_000);

  it("is covered by an outer lease holding the gate's semaphores and minimum", async () => {
    const fixture = setupGateAdmission({
      max: 1,
      minimum: { memoryMb: 512 },
    });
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
        ...(fixture.gateMinimum !== undefined
          ? { minimum: fixture.gateMinimum }
          : {}),
        priority: 0,
        waitLimitMs: 5_000,
      },
      { dbPath: fixture.dbPath, inheritable: true },
    );
    try {
      const covered = startRunner(fixture, ["green.test.ts"], {
        SHIM_LABEL: "covered",
        SHIM_SLEEP_MS: "200",
        [TESTS_GATE_WAIT_ENV]: "1",
      });
      const result = await covered.done;
      expect(result.code).toBe(0);
      const holds = gateHolds(fixture);
      expect(holds).toHaveLength(1);
      expect(holds[0]?.ownerPid).toBe(process.pid);
    } finally {
      await outer.release();
    }
  }, 60_000);

  it("runs without a lease when no factory config or test gate exists", async () => {
    for (const options of [{ config: false }, { gate: false }]) {
      const fixture = setupGateAdmission(options);
      const result = await startRunner(fixture, ["green.test.ts"], {
        SHIM_LABEL: "unleased",
        SHIM_SLEEP_MS: "50",
      }).done;
      expect(result.code).toBe(0);
      expect(fs.readFileSync(fixture.log, "utf8")).toContain("unleased:start:");
      expect(fs.existsSync(fixture.dbPath)).toBe(false);
    }
  }, 60_000);

  it("allows three runs at once under the configured gate max, with no old two-slot wait", async () => {
    const fixture = setupGateAdmission({
      max: 8,
      minimum: { memoryMb: 64 },
    });
    const waitFile = path.join(fixture.dir, "release-concurrent");
    const runs = ["a", "b", "c"].map((label) =>
      startRunner(fixture, ["green.test.ts"], {
        SHIM_LABEL: label,
        SHIM_WAIT_FILE: waitFile,
      }),
    );
    try {
      await waitFor(
        () => {
          if (!fs.existsSync(fixture.log)) return undefined;
          const starts = parseEvents(fixture.log).filter(
            (event) => event.kind === "start",
          );
          return gateHolds(fixture).length === 3 && starts.length >= 3
            ? true
            : undefined;
        },
        "three concurrent runner starts",
        20_000,
      );
      expect(gateHolds(fixture)).toHaveLength(3);
      fs.writeFileSync(waitFile, "go");
      const results = await Promise.all(runs.map((run) => run.done));
      expect(results.map((result) => result.code)).toEqual([0, 0, 0]);
    } finally {
      for (const run of runs) {
        if (run.child.exitCode === null) run.child.kill("SIGKILL");
      }
    }
  }, 60_000);

  it("uses FACTORY_GATE_CPUS for the worker count when exported", async () => {
    const fixture = setupGateAdmission({ max: 2 });
    const workersLog = path.join(fixture.dir, "workers.jsonl");
    const run = startRunner(fixture, ["green.test.ts"], {
      SHIM_LABEL: "workers",
      SHIM_SLEEP_MS: "50",
      SHIM_WORKERS_LOG: workersLog,
      [GATE_CPUS_ENV]: "3",
    });
    const result = await run.done;
    expect(result.code).toBe(0);
    const entry = JSON.parse(
      fs.readFileSync(workersLog, "utf8").trim().split("\n")[0] ?? "{}",
    ) as { workers?: number };
    expect(entry.workers).toBe(3);
  }, 60_000);

  it("waits for the gate max rather than a tight gate deadline on a full gate", async () => {
    const fixture = setupGateAdmission();
    const releases = await occupyGateUnits(fixture, 2, 2);
    try {
      const run = startRunner(fixture, ["green.test.ts"], {
        SHIM_LABEL: "queued",
        SHIM_SLEEP_MS: "200",
        [TESTS_GATE_WAIT_ENV]: "5",
        [GATE_DEADLINE_ENV]: String(Date.now() + 60_000),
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
      await releases[0]!();
      const result = await run.done;
      expect(result.code).toBe(0);
      expect(fs.readFileSync(fixture.log, "utf8")).toContain("queued:start:");
    } finally {
      await Promise.all(releases.map((release) => release()));
    }
  }, 60_000);

  it("exits 126 with a refusal record when the gate minimum is impossible", async () => {
    const fixture = setupGateAdmission({
      minimum: { memoryMb: readMachineCapacity().totalMemoryMb + 100_000 },
    });
    const record = path.join(fixture.dir, "refusal.json");
    const result = await startRunner(fixture, ["green.test.ts"], {
      SHIM_LABEL: "impossible",
      [TESTS_GATE_REFUSAL_PATH_ENV]: record,
    }).done;
    expect(result.code).toBe(126);
    expect(result.stderr).toContain("cannot be met");
    expect(result.stderr).not.toContain("    at ");
    const refusal = JSON.parse(fs.readFileSync(record, "utf8")) as {
      kind?: string;
      detail?: string;
    };
    expect(refusal.kind).toBe("tests-gate-lease-timeout");
    expect(refusal.detail).toContain("cannot be met");
  }, 60_000);

  it("exits 126 with one line and a record when the factory config cannot be resolved", async () => {
    const fixture = setupGateAdmission();
    fs.writeFileSync(fixture.configPath, "baseBranch: [invalid\n");
    const record = path.join(fixture.dir, "refusal-config.json");
    const result = await startRunner(fixture, ["green.test.ts"], {
      SHIM_LABEL: "badconfig",
      [TESTS_GATE_REFUSAL_PATH_ENV]: record,
    }).done;
    expect(result.code).toBe(126);
    expect(result.stderr).toContain("lease admission failed");
    expect(result.stderr.trim().split(/\r?\n/)).toHaveLength(1);
    const refusal = JSON.parse(fs.readFileSync(record, "utf8")) as {
      detail?: string;
    };
    expect(refusal.detail?.length ?? 0).toBeGreaterThan(0);
  }, 60_000);

  it("names the blocking memory reason instead of an unrelated semaphore holder", async () => {
    const capacity = readMachineCapacity();
    const fixture = setupGateAdmission({
      max: 8,
      minimum: { memoryMb: capacity.totalMemoryMb },
    });
    const record = path.join(fixture.dir, "refusal-memory.json");
    const releases = await occupyGateUnits(fixture, 8, 1);
    try {
      const result = await startRunner(fixture, ["green.test.ts"], {
        SHIM_LABEL: "memory",
        [TESTS_GATE_WAIT_ENV]: "0.5",
        [TESTS_GATE_REFUSAL_PATH_ENV]: record,
      }).done;
      expect(result.code).toBe(126);
      expect(result.stderr).toContain("memoryMb");
      expect(result.stderr).not.toContain(`held by pid ${process.pid}`);
      const refusal = JSON.parse(fs.readFileSync(record, "utf8")) as {
        detail?: string;
        holders?: string[];
        waitingFor?: unknown[];
      };
      expect(refusal.detail).toContain("memoryMb");
      expect(refusal.holders).toEqual([]);
      expect(refusal.waitingFor?.length ?? 0).toBeGreaterThan(0);
    } finally {
      await Promise.all(releases.map((release) => release()));
    }
  }, 60_000);

  it("takes the lease of the suite's own gate, not always tests", async () => {
    const fixture = setupGateAdmission({ max: 1 });
    fs.writeFileSync(
      fixture.configPath,
      [
        "baseBranch: main",
        "gates:",
        "  - id: tests",
        '    command: "bun test"',
        "    semaphores: [tests-gate]",
        "    minimum:",
        "      memoryMb: 512",
        "  - id: agent-flow",
        '    command: "bun test"',
        "    semaphores: [agent-flow]",
        "    minimum:",
        "      memoryMb: 512",
        "semaphores:",
        "  - name: tests-gate",
        "    max: 1",
        "  - name: agent-flow",
        "    max: 1",
        "",
      ].join("\n"),
    );
    fs.copyFileSync(
      path.join(fixture.dir, "green.test.ts"),
      path.join(fixture.dir, "other.test.ts"),
    );
    const suitesDir = path.join(fixture.dir, "config");
    fs.mkdirSync(suitesDir, { recursive: true });
    fs.writeFileSync(
      path.join(suitesDir, "test-suites.json"),
      JSON.stringify({
        suites: [
          {
            name: "fast",
            description: "Fast tests",
            files: ["green.test.ts"],
            hangBoundSec: 60,
          },
          {
            name: "agent-flow",
            description: "Agent flow tests",
            files: ["other.test.ts"],
            hangBoundSec: 60,
          },
        ],
      }),
    );

    const holdGate = async (name: string) =>
      acquireLease(
        {
          semaphores: [
            {
              name,
              max: 1,
              declaredIn: fixture.configPath,
              scope: repoLeaseScope(fixture.dir),
            },
          ],
          priority: 0,
          waitLimitMs: 5_000,
        },
        { dbPath: fixture.dbPath, inheritable: false },
      );

    const testsGate = await holdGate("tests-gate");
    try {
      const result = await startRunner(fixture, ["--suite", "agent-flow"], {
        SHIM_LABEL: "suite-gate",
        SHIM_SLEEP_MS: "50",
        [TESTS_GATE_WAIT_ENV]: "0.3",
      }).done;
      expect(result.code).toBe(0);
      expect(fs.readFileSync(fixture.log, "utf8")).toContain(
        "suite-gate:start:",
      );
    } finally {
      await testsGate.release();
    }

    const agentFlowGate = await holdGate("agent-flow");
    try {
      const result = await startRunner(fixture, ["--suite", "agent-flow"], {
        SHIM_LABEL: "suite-gate",
        SHIM_SLEEP_MS: "50",
        [TESTS_GATE_WAIT_ENV]: "0.3",
      }).done;
      expect(result.code).toBe(126);
      expect(result.stderr).toContain("agent-flow");
    } finally {
      await agentFlowGate.release();
    }
  }, 60_000);
});
