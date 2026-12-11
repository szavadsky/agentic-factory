import { describe, expect, it } from "bun:test";
import { renderContextPack } from "../../src/kernel/context-pack.js";
import type { TestRunConditions } from "../../src/kernel/run-conditions-types.js";
import {
  checkTestRuntimes,
  recordTestRuntimes,
  testRuntimeComparison,
} from "../../src/kernel/test-runtimes.js";
import { basePackInput, script, task } from "./helpers.js";
import { cleanupFlowRepo, makeRuntime, setupFlowRepo } from "./s2-helpers.js";

describe("tester tier comparison", () => {
  function runtimeChecks(testRuntimes: Record<string, number>) {
    return [
      {
        name: "tests",
        ok: true,
        summary: "pass",
        output: "",
        fingerprint: "fp",
        details: { roots: ["/wt"], testRuntimes },
      },
    ];
  }

  function tierFixture() {
    return [
      script(1, {
        iteration: 0,
        step: "baseline",
        checks: runtimeChecks({
          "test/fast.test.ts > fast-a": 100,
          "test/fast.test.ts > fast-b": 200,
          "test/slow.test.ts > slow-a": 1000,
          "test/slow.test.ts > slow-b": 2000,
          "test/removed.test.ts > gone": 400,
        }),
      }),
      script(2, {
        iteration: 1,
        step: "baseline",
        checks: runtimeChecks({
          "test/fast.test.ts > fast-a": 110,
          "test/fast.test.ts > fast-b": 190,
          "test/fast.test.ts > fast-c": 60,
        }),
      }),
      script(3, {
        iteration: 1,
        step: "tester",
        checks: [
          {
            name: "slow-tests",
            ok: true,
            summary: "pass",
            output: "",
            fingerprint: "fp",
            details: {
              roots: ["/wt"],
              testRuntimes: {
                "test/slow.test.ts > slow-a": 800,
                "test/slow.test.ts > slow-b": 1800,
              },
            },
          },
        ],
      }),
    ];
  }

  it("joins the fast-only head run with the tester's slow gate and headlines the shared tests", () => {
    const comparison = testRuntimeComparison(tierFixture());
    expect(comparison?.current).toEqual({
      seq: 2,
      iteration: 1,
      step: "baseline",
      record: "00002-i1-a-baseline-r1",
      joinedRecord: "00003-i1-a-tester-r1",
      totalMs: 2960,
      testCount: 5,
      tests: {
        "test/fast.test.ts > fast-a": 110,
        "test/fast.test.ts > fast-b": 190,
        "test/fast.test.ts > fast-c": 60,
        "test/slow.test.ts > slow-a": 800,
        "test/slow.test.ts > slow-b": 1800,
      },
      conditions: {
        cache: "unknown",
        workers: null,
        fileCount: 0,
        suite: null,
      },
    });
    expect(comparison?.sharedTestCount).toBe(4);
    expect(comparison?.sharedGoalStartMs).toBe(3300);
    expect(comparison?.sharedCurrentMs).toBe(2900);
    expect(comparison?.onlyGoalStartCount).toBe(1);
    expect(comparison?.onlyCurrentCount).toBe(1);
    expect(comparison?.deltaMs).toBe(-400);
    expect(comparison?.deltaPct).toBeCloseTo(-12.1212, 3);
    expect(comparison?.rows).toContainEqual({
      name: "test/slow.test.ts > slow-a",
      goalStartMs: 1000,
      currentMs: 800,
      deltaMs: -200,
    });

    const input = basePackInput(comparison);
    const pack = renderContextPack(input);
    expect(pack).toContain(
      "- total: 2.90s across 4 shared tests vs goal-start 3.30s (-400ms, -12.1%); 1 only at goal start, 1 only now",
    );
    expect(pack).toContain(
      "| test/slow.test.ts > slow-a | 800ms | 1.00s | -200ms |",
    );
    expect(pack).toContain(
      "| test/slow.test.ts > slow-b | 1.80s | 2.00s | -200ms |",
    );
    expect(pack).toContain("| test/fast.test.ts > fast-c | 60ms | - | new |");
    expect(pack).toContain(
      "| test/removed.test.ts > gone | - | 400ms | removed |",
    );
    const collapsed = renderContextPack({ ...input, fullSections: [] });
    expect(collapsed).toContain(
      "- total 2.90s across 4 shared tests vs goal-start 3.30s (-400ms, -12.1%); 1 only at goal start, 1 only now",
    );
  });

  it("reports the later tester run's times, not the first tester run's", () => {
    const records = [
      ...tierFixture(),
      script(4, {
        iteration: 1,
        step: "tester",
        checks: runtimeChecks({
          "test/slow.test.ts > slow-a": 500,
          "test/slow.test.ts > slow-b": 1500,
        }),
      }),
    ];
    const comparison = testRuntimeComparison(records);
    expect(comparison?.current?.tests["test/slow.test.ts > slow-a"]).toBe(500);
    expect(comparison?.current?.tests["test/slow.test.ts > slow-b"]).toBe(1500);
  });

  it("lets the tester's time win for a label timed in both head and tester runs", () => {
    const label = "test/fast.test.ts > fast-a";
    const records = [
      script(1, {
        iteration: 0,
        step: "baseline",
        checks: runtimeChecks({ [label]: 100 }),
      }),
      script(2, {
        iteration: 1,
        step: "baseline",
        checks: runtimeChecks({ [label]: 110 }),
      }),
      script(3, {
        iteration: 1,
        step: "tester",
        checks: runtimeChecks({ [label]: 900 }),
      }),
    ];
    const comparison = testRuntimeComparison(records);
    expect(comparison?.current?.tests[label]).toBe(900);
    expect(comparison?.rows).toContainEqual({
      name: label,
      goalStartMs: 100,
      currentMs: 900,
      deltaMs: 800,
    });
  });

  it("keeps a tester record's per-test map through the store", async () => {
    const { repo, goal } = setupFlowRepo();
    try {
      const runtime = await makeRuntime(repo, goal, {});
      await runtime.store.appendRecord(
        { iteration: 1, step: "tester", round: 1, actor: "script" },
        {
          ok: true,
          checks: runtimeChecks({ "test/slow.test.ts > slow-a": 800 }),
        },
      );
      const tester = (await runtime.store.listRecords()).find(
        (record) => record.step === "tester",
      );
      const check = tester?.checks?.[0];
      if (!tester || !check) throw new Error("expected a tester record");
      expect(checkTestRuntimes(check)).toEqual({
        "test/slow.test.ts > slow-a": 800,
      });
      expect(recordTestRuntimes(tester)).toMatchObject({
        step: "tester",
        totalMs: 800,
        testCount: 1,
      });
    } finally {
      cleanupFlowRepo(repo);
    }
  });
});

describe("comparison run conditions", () => {
  const conditions: TestRunConditions = {
    cache: "miss",
    workers: 10,
    fileCount: 259,
    suite: "fast",
  };

  function conditionChecks(
    testRuntimes: Record<string, number>,
    testRunConditions: TestRunConditions,
  ) {
    return [
      {
        name: "tests",
        ok: true,
        summary: "pass",
        output: "",
        fingerprint: "fp",
        details: { testRuntimes, testRunConditions },
      },
    ];
  }

  it("compares a pair whose file sets differ when cache, workers and suite match", () => {
    const records = [
      script(1, {
        iteration: 0,
        step: "baseline",
        checks: conditionChecks(
          { "a.test.ts > a": 100, "removed.test.ts > removed": 50 },
          conditions,
        ),
      }),
      script(2, {
        iteration: 1,
        slug: "t1",
        step: "merge-checks",
        checks: conditionChecks(
          { "a.test.ts > a": 140, "added.test.ts > added": 60 },
          { ...conditions, fileCount: 261 },
        ),
      }),
    ];

    const comparison = testRuntimeComparison(records);
    expect(comparison?.noComparison).toBeUndefined();
    expect(comparison?.sharedTestCount).toBe(1);
    expect(comparison?.sharedGoalStartMs).toBe(100);
    expect(comparison?.sharedCurrentMs).toBe(140);
    expect(comparison?.onlyGoalStartCount).toBe(1);
    expect(comparison?.onlyCurrentCount).toBe(1);
    expect(comparison?.deltaMs).toBe(40);
  });

  it("refuses a comparison when a merge-checks record merged differing file sets", () => {
    const records = [
      script(1, {
        iteration: 0,
        step: "baseline",
        checks: conditionChecks({ "a.test.ts > a": 100 }, conditions),
      }),
      script(2, {
        iteration: 1,
        slug: "t1",
        step: "merge-checks",
        checks: [
          ...conditionChecks({ "a.test.ts > a": 140 }, conditions),
          ...conditionChecks(
            { "b.test.ts > b": 60 },
            { ...conditions, fileCount: 261 },
          ),
        ],
      }),
    ];

    const unknown: TestRunConditions = {
      cache: "unknown",
      workers: null,
      fileCount: 0,
      suite: null,
    };
    expect(recordTestRuntimes(records[1]!)?.conditions).toEqual(unknown);
    const comparison = testRuntimeComparison(records);
    expect(comparison?.noComparison).toEqual({
      reason: "conditions-differ",
      goalStart: conditions,
      current: unknown,
    });
    expect(comparison?.deltaMs).toBeNull();
  });
});
