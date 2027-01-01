import { beforeAll, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  retryBudgetMsFor,
  retryCaseBoundMs,
} from "../../scripts/run-tests-wall.js";
import { parseJunit } from "../../src/core/checks/junit.js";
import { runProcess } from "../../src/core/proc.js";
import {
  encodeRunBudget,
  RUN_BUDGET_ENV,
  RUN_TIMEOUT_EXIT_CODE,
} from "../../src/core/run-budget.js";
import {
  SAFETY_MARGIN,
  SUITE_OVERHEAD_MS,
  UNKNOWN_TEST_DEFAULT_MS,
} from "../../src/core/suite-limit.js";
import { emptyTestDurations } from "../../src/core/test-durations.js";
import { gateSummary } from "../../src/kernel/gates-capture.js";
import { GATE_DEADLINE_ENV } from "../../src/kernel/gates-deadline.js";
import { hostFault } from "../../src/kernel/infra-gates.js";
import { makeTmp } from "../helpers/tmp.js";

const RUNNER = path.resolve(import.meta.dir, "../../scripts/run-tests.ts");

/** How long after its exported deadline the simulated gate kill lands. */
const KILL_LAG_SEC = 1;

describe("retryBudgetMsFor and retryCaseBoundMs", () => {
  it("uses the remaining computed suite limit instead of a 120s cap", () => {
    expect(retryBudgetMsFor(600_000)).toBe(600_000);
    expect(retryBudgetMsFor(1_800_000, 2_730_000)).toBe(1_800_000);
    expect(retryBudgetMsFor(-5_000, 90_000)).toBe(0);
  });

  it("bounds a retry by the expected attempt time when it is tighter than the remaining suite limit", () => {
    expect(retryBudgetMsFor(1_800_000, 45_000)).toBe(45_000);
    expect(retryBudgetMsFor(300_000, 1_800_000)).toBe(300_000);
  });

  it("sizes a slow recorded file past 120s after normalizing host slowdown", () => {
    const bound = retryCaseBoundMs({
      file: "test/slow.test.ts",
      candidateDurationsMs: [500_000],
      durations: {
        version: 1,
        files: {
          "test/slow.test.ts": { durationMs: 600_000, hostSlowdown: 2 },
        },
      },
      hostSlowdown: 1.5,
    });
    // 600s / 2 * 1.5 = 450s < 500s observed candidate -> uses 500s * safetyMargin + overhead
    expect(bound).toBeGreaterThan(120_000);
    expect(bound).toBe(Math.ceil(500_000 * SAFETY_MARGIN + SUITE_OVERHEAD_MS));
  });

  it("uses the observed slow candidate when a file has no duration history", () => {
    const bound = retryCaseBoundMs({
      file: "test/unknown-slow.test.ts",
      candidateDurationsMs: [600_000],
      durations: emptyTestDurations(),
      hostSlowdown: 1,
    });
    expect(bound).toBe(Math.ceil(600_000 * SAFETY_MARGIN + SUITE_OVERHEAD_MS));

    const fastFallback = retryCaseBoundMs({
      file: "test/unknown-fast.test.ts",
      candidateDurationsMs: [200],
      durations: emptyTestDurations(),
      hostSlowdown: 1,
    });
    expect(fastFallback).toBe(
      Math.ceil(UNKNOWN_TEST_DEFAULT_MS * SAFETY_MARGIN + SUITE_OVERHEAD_MS),
    );
  });

  it("sums multiple sequential candidate durations for a file with no duration history", () => {
    const bound = retryCaseBoundMs({
      file: "test/unknown-multi.test.ts",
      candidateDurationsMs: [300_000, 400_000],
      durations: emptyTestDurations(),
      hostSlowdown: 1,
    });
    // Sequential candidates add up: 300s + 400s = 700s, not the 400s max.
    expect(bound).toBe(Math.ceil(700_000 * SAFETY_MARGIN + SUITE_OVERHEAD_MS));
  });

  it("keeps a fast recorded file bounded far below a large suite limit", () => {
    const bound = retryCaseBoundMs({
      file: "test/fast.test.ts",
      candidateDurationsMs: [200],
      durations: {
        version: 1,
        files: {
          "test/fast.test.ts": { durationMs: 5_000, hostSlowdown: 1 },
        },
      },
      hostSlowdown: 1,
    });
    expect(bound).toBe(Math.ceil(5_000 * SAFETY_MARGIN + SUITE_OVERHEAD_MS));
    expect(retryBudgetMsFor(1_800_000, bound)).toBe(bound);
  });
});

describe("cut exit classification", () => {
  it("reports exit code RUN_TIMEOUT_EXIT_CODE as a timeout, not a red test", () => {
    const res = {
      code: RUN_TIMEOUT_EXIT_CODE,
      stdout: "",
      stderr: "tests gate: retry deadline 30s exceeded",
      timedOut: false,
      aborted: false,
      durationMs: 30_000,
      suspendDetected: false,
      suspendGapMs: 0,
    };
    expect(hostFault(res)).toBe("timeout");
    expect(
      gateSummary(
        { id: "tests", command: "bun test", timeoutSec: 600 },
        "linux",
        res,
        [],
        undefined,
        undefined,
        undefined,
        false,
        true,
        { displayTruncated: false, droppedBytes: 0, findingSource: "report" },
      ),
    ).toBe("timed out after 600s");
  });
});

describe("tests gate wall", () => {
  let root: string;

  beforeAll(() => {
    root = makeTmp("run-tests-wall-");
    const fixtures: Record<string, string[]> = {
      "hangs.test.ts": [
        'it("hangs", async () => {',
        "  await new Promise((resolve) => setTimeout(resolve, 60_000));",
        "});",
      ],
      "hang-bound.test.ts": [
        'it("hits its hang bound", async () => {',
        "  await new Promise((resolve) => setTimeout(resolve, 60_000));",
        "}, 500);",
      ],
      "retry-hangs.test.ts": [
        'const marker = path.join(import.meta.dir, "retry-hangs.marker");',
        "const first = fs.existsSync(marker);",
        'it("times out once then hangs on retry", async () => {',
        "  if (first) fs.rmSync(marker);",
        "  await new Promise((resolve) => setTimeout(resolve, 60_000));",
        "}, first ? 250 : 60_000);",
      ],
      "late-flake.test.ts": [
        'const marker = path.join(import.meta.dir, "late-flake.marker");',
        'it("times out once then recovers", async () => {',
        "  if (!fs.existsSync(marker)) return;",
        "  fs.rmSync(marker);",
        "  await new Promise((resolve) => setTimeout(resolve, 4_000));",
        "}, 3_000);",
      ],
      "persistent.test.ts": [
        'it("always fails", () => {',
        "  expect(1).toBe(2);",
        "});",
      ],
    };
    for (const [name, body] of Object.entries(fixtures)) {
      fs.writeFileSync(
        path.join(root, name),
        [
          'import { expect, it } from "bun:test";',
          'import fs from "node:fs";',
          'import path from "node:path";',
          ...body,
          "",
        ].join("\n"),
      );
    }
  });

  /** The ambient gate's wall and reports must not reach the nested runner. */
  function runnerEnv(
    env: Record<string, string>,
  ): Record<string, string | undefined> {
    return {
      FACTORY_JUNIT_PATH: undefined,
      FACTORY_FLAKE_PATH: undefined,
      FACTORY_RUN_CONDITIONS_PATH: undefined,
      FACTORY_RUN_WAITS_PATH: undefined,
      FACTORY_RUN_BUDGET: undefined,
      FACTORY_SUITE_TIMEOUT_SEC: undefined,
      FACTORY_TIMEOUT_ATTEMPTS: undefined,
      [GATE_DEADLINE_ENV]: undefined,
      ...env,
    };
  }

  function runRunner(
    file: string,
    env: Record<string, string>,
  ): { code: number | null; stderr: string; output: string } {
    const result = spawnSync(process.execPath, [RUNNER, file], {
      cwd: root,
      encoding: "utf8",
      env: { ...process.env, ...runnerEnv(env) },
    });
    return {
      code: result.status,
      stderr: result.stderr,
      output: `${result.stdout}${result.stderr}`,
    };
  }

  /**
   * Runs the runner as a gate does: an exported deadline `wallSec` out and a
   * kill that lands `KILL_LAG_SEC` after it.
   */
  function runAsGate(file: string, wallSec: number) {
    return runProcess({
      cmd: [process.execPath, RUNNER, file],
      cwd: root,
      env: runnerEnv({
        [GATE_DEADLINE_ENV]: String(Date.now() + wallSec * 1000),
      }),
      timeoutSec: wallSec + KILL_LAG_SEC,
    });
  }

  it("ends a sweep that used up the gate's wall as the gate's timeout", async () => {
    const res = await runAsGate("hangs.test.ts", 3);
    expect(res.stderr).toContain("suite deadline");
    expect(hostFault(res)).toBe("timeout");
  });

  it("ends a retry that used up the gate's wall as the gate's timeout", async () => {
    fs.writeFileSync(path.join(root, "retry-hangs.marker"), "once\n");
    const res = await runAsGate("retry-hangs.test.ts", 5);
    expect(res.stderr).toContain("retry deadline");
    expect(hostFault(res)).toBe("timeout");
  });

  it("exits with RUN_TIMEOUT_EXIT_CODE and clears stale junit when its own budget cuts a retry", async () => {
    fs.writeFileSync(path.join(root, "retry-hangs.marker"), "once\n");
    const report = path.join(root, "cut-retry.junit.xml");
    const res = await runProcess({
      cmd: [process.execPath, RUNNER, "retry-hangs.test.ts"],
      cwd: root,
      env: runnerEnv({
        FACTORY_JUNIT_PATH: report,
        [RUN_BUDGET_ENV]: encodeRunBudget({
          version: 1,
          limitMs: 2_500,
          parts: [{ name: "handed", value: "yes" }],
        }),
      }),
      timeoutSec: 30,
    });
    expect(res.timedOut).toBe(false);
    expect(res.code).toBe(RUN_TIMEOUT_EXIT_CODE);
    expect(hostFault(res)).toBe("timeout");
    expect(res.stderr).toContain("retry deadline");
    expect(res.stderr).not.toContain("short file set");
    expect(res.stderr).not.toContain("missing report");
    expect(fs.existsSync(report)).toBe(false);
  });

  it("exits with RUN_TIMEOUT_EXIT_CODE when its own budget cuts a sweep", async () => {
    const report = path.join(root, "cut-sweep.junit.xml");
    const res = await runProcess({
      cmd: [process.execPath, RUNNER, "hangs.test.ts"],
      cwd: root,
      env: runnerEnv({
        FACTORY_JUNIT_PATH: report,
        FACTORY_SUITE_TIMEOUT_SEC: "2",
      }),
      timeoutSec: 30,
    });
    expect(res.timedOut).toBe(false);
    expect(res.code).toBe(RUN_TIMEOUT_EXIT_CODE);
    expect(hostFault(res)).toBe("timeout");
    expect(res.stderr).toContain("suite deadline");
    expect(res.stderr).not.toContain("short file set");
    expect(res.stderr).not.toContain("missing report");
    expect(fs.existsSync(report)).toBe(false);
  });

  it("names a case that hit its hang bound as a red, not a timeout", async () => {
    const res = await runAsGate("hang-bound.test.ts", 60);
    expect(hostFault(res)).toBeUndefined();
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("hits its hang bound");
    expect(res.stderr).not.toContain("deadline");
  });

  it("gives the sweep the whole wall and recovers a late flake in what is left", () => {
    // A 3s sweep of an 8s wall leaves the 3s retry more than the quarter share
    // an earlier reserve would have held back.
    fs.writeFileSync(path.join(root, "late-flake.marker"), "once\n");
    const report = path.join(root, "late-flake.junit.xml");
    const flakes = path.join(root, "late-flake.flakes.json");
    const result = runRunner("late-flake.test.ts", {
      FACTORY_SUITE_TIMEOUT_SEC: "9",
      FACTORY_JUNIT_PATH: report,
      FACTORY_FLAKE_PATH: flakes,
    });
    expect(result.code).toBe(0);
    expect(result.stderr).not.toContain("deadline");
    expect(parseJunit(fs.readFileSync(report, "utf8")).suiteFailed).toBe(false);
    expect(JSON.parse(fs.readFileSync(flakes, "utf8"))).toMatchObject([
      { file: "late-flake.test.ts" },
    ]);
  });

  it("fails an assertion on the merits without repeating it", () => {
    const report = path.join(root, "persistent.junit.xml");
    const result = runRunner("persistent.test.ts", {
      FACTORY_SUITE_TIMEOUT_SEC: "30",
      FACTORY_JUNIT_PATH: report,
    });
    expect(result.code).toBe(1);
    expect(result.output).not.toContain("re-running");
    expect(result.stderr).not.toContain("deadline");
    const parsed = parseJunit(fs.readFileSync(report, "utf8"));
    expect(parsed.cases.filter((c) => c.status === "fail")).toHaveLength(1);
  });
});
