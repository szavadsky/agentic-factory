import { describe, expect, it } from "bun:test";
import { suiteWalls } from "../../src/kernel/test-runtimes.js";
import type { StepRecord } from "../../src/kernel/types.js";
import { rec, script } from "./helpers.js";

describe("suiteWalls", () => {
  const conditions = (suite: string | null) => ({
    cache: "miss" as const,
    workers: 10,
    fileCount: 1,
    suite,
  });
  const walled = (suite: string | null, wallMs?: number) => [
    {
      name: suite ?? "tests",
      ok: true,
      summary: "pass",
      output: "",
      fingerprint: "fp",
      details: {
        roots: ["/wt"],
        testRuntimes: { "a.test.ts > a": 10 },
        testRunConditions: conditions(suite),
        ...(wallMs === undefined ? {} : { gateWallMs: wallMs }),
      },
    },
  ];

  it("keeps the last recorded wall per suite and marks walls over 300s", () => {
    const records: StepRecord[] = [
      script(1, {
        iteration: 0,
        step: "baseline",
        checks: walled("fast", 60_000),
      }),
      script(2, {
        iteration: 1,
        step: "tester",
        checks: [
          ...walled("agent-resume", 182_000),
          ...walled("steer-scenarios", 310_000),
        ],
      }),
      script(3, {
        iteration: 2,
        step: "tester",
        checks: walled("fast", 70_000),
      }),
    ];
    expect(suiteWalls(records)).toEqual([
      {
        suite: "agent-resume",
        wallMs: 182_000,
        waitMs: 0,
        overBudget: false,
        seq: 2,
      },
      { suite: "fast", wallMs: 70_000, waitMs: 0, overBudget: false, seq: 3 },
      {
        suite: "steer-scenarios",
        wallMs: 310_000,
        waitMs: 0,
        overBudget: true,
        seq: 2,
      },
    ]);
  });

  it("treats exactly 300s as within budget", () => {
    const records: StepRecord[] = [
      script(1, {
        iteration: 0,
        step: "baseline",
        checks: walled("fast", 300_000),
      }),
    ];
    expect(suiteWalls(records)).toEqual([
      { suite: "fast", wallMs: 300_000, waitMs: 0, overBudget: false, seq: 1 },
    ]);
  });

  it("falls back to the record wall for a lone check without a gate wall", () => {
    const records: StepRecord[] = [
      script(1, {
        iteration: 0,
        step: "baseline",
        wallMs: 310_000,
        checks: walled("fast"),
      }),
    ];
    expect(suiteWalls(records)).toEqual([
      { suite: "fast", wallMs: 310_000, waitMs: 0, overBudget: true, seq: 1 },
    ]);
  });

  it("skips a shared wall it cannot attribute and a reused zero wall", () => {
    const records: StepRecord[] = [
      script(1, {
        iteration: 0,
        step: "baseline",
        wallMs: 310_000,
        checks: [...walled("fast"), ...walled("agent-resume")],
      }),
      script(2, {
        iteration: 1,
        step: "tester",
        wallMs: 0,
        reusedFrom: 1,
        checks: walled("steer-scenarios"),
      }),
    ];
    expect(suiteWalls(records)).toEqual([]);
  });

  it("ignores non-gate steps, unended records and checks without a suite", () => {
    const records: StepRecord[] = [
      rec(1, { step: "implement", checks: walled("fast", 310_000) }),
      script(2, {
        iteration: 0,
        step: "baseline",
        endedAt: undefined,
        checks: walled("fast", 310_000),
      }),
      script(3, {
        iteration: 0,
        step: "baseline",
        checks: walled(null, 310_000),
      }),
    ];
    expect(suiteWalls(records)).toEqual([]);
  });
});
