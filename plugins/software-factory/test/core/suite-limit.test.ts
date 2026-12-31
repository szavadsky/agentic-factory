import { describe, expect, it } from "bun:test";
import {
  computeSuiteLimit,
  expectedFileDurationMs,
  REPEAT_ROOM,
  SAFETY_MARGIN,
  SUITE_OVERHEAD_MS,
  UNKNOWN_TEST_DEFAULT_MS,
} from "../../src/core/suite-limit.js";
import type { RunBudget } from "../../src/core/run-budget.js";
import { emptyTestDurations } from "../../src/core/test-durations.js";
import type { TestDurations } from "../../src/core/test-durations-types.js";

function part(budget: RunBudget, name: string): string | undefined {
  return budget.parts.find((entry) => entry.name === name)?.value;
}

function durations(
  files: Record<string, { durationMs: number; hostSlowdown: number }>,
): TestDurations {
  return { version: 1, files };
}

describe("computeSuiteLimit", () => {
  it("counts a test with no recorded duration at the generous default", () => {
    const result = computeSuiteLimit({
      tests: ["test/a.test.ts", "test/b.test.ts"],
      durations: emptyTestDurations(),
      workers: 2,
      hostSlowdown: 1,
    });
    expect(result.selected).toBe(2);
    expect(result.recorded).toBe(0);
    expect(result.unknown).toBe(2);
    expect(result.expectedWallMs).toBe(UNKNOWN_TEST_DEFAULT_MS);
    expect(result.limitMs).toBe(
      Math.ceil(
        UNKNOWN_TEST_DEFAULT_MS * SAFETY_MARGIN * REPEAT_ROOM +
          SUITE_OVERHEAD_MS,
      ),
    );
    expect(result.budget.limitMs).toBe(result.limitMs);
    expect(part(result.budget, "selected")).toBe("2");
    expect(part(result.budget, "recorded")).toBe("0");
    expect(part(result.budget, "unknown")).toBe("2");
    expect(part(result.budget, "unknownDefault")).toBe("60s");
    expect(part(result.budget, "workers")).toBe("2");
    expect(part(result.budget, "hostSpeed")).toBe("1.00x");
    expect(part(result.budget, "safetyMargin")).toBe("1.5x");
    expect(part(result.budget, "repeatRoom")).toBe("2x");
    expect(part(result.budget, "overhead")).toBe("30s");
  });

  it("normalizes recorded durations by their run's slowdown and scales them to this run", () => {
    const result = computeSuiteLimit({
      tests: ["./test/a.test.ts", "test/b.test.ts"],
      durations: durations({
        "test/a.test.ts": { durationMs: 20_000, hostSlowdown: 2 },
        "test/b.test.ts": { durationMs: 15_000, hostSlowdown: 1 },
      }),
      workers: 2,
      hostSlowdown: 2,
    });
    // a: 20s / 2 * 2 = 20s; b: 15s / 1 * 2 = 30s; spread over 2 workers = 30s.
    expect(result.recorded).toBe(2);
    expect(result.unknown).toBe(0);
    expect(result.expectedWallMs).toBe(30_000);
    expect(result.limitMs).toBe(30_000 * 1.5 * 2 + 30_000);
    expect(part(result.budget, "recorded")).toBe("2");
    expect(part(result.budget, "unknown")).toBe("0");
    expect(part(result.budget, "expected")).toBe("30s");
    expect(part(result.budget, "hostSpeed")).toBe("2.00x");
  });

  it("spreads durations over workers without falling below the longest single test", () => {
    const parallel = computeSuiteLimit({
      tests: ["a.test.ts", "b.test.ts", "c.test.ts"],
      durations: durations({
        "a.test.ts": { durationMs: 10_000, hostSlowdown: 1 },
        "b.test.ts": { durationMs: 10_000, hostSlowdown: 1 },
        "c.test.ts": { durationMs: 10_000, hostSlowdown: 1 },
      }),
      workers: 2,
      hostSlowdown: 1,
    });
    expect(parallel.expectedWallMs).toBe(20_000);
    expect(parallel.limitMs).toBe(20_000 * 1.5 * 2 + 30_000);

    const single = computeSuiteLimit({
      tests: ["long.test.ts"],
      durations: durations({
        "long.test.ts": { durationMs: 40_000, hostSlowdown: 1 },
      }),
      workers: 4,
      hostSlowdown: 1,
    });
    expect(single.expectedWallMs).toBe(40_000);
    expect(single.limitMs).toBe(40_000 * 1.5 * 2 + 30_000);
  });

  it("treats invalid records as unknown and never scales below a 1x host slowdown", () => {
    const result = computeSuiteLimit({
      tests: ["bad.test.ts", "zero.test.ts", "slow.test.ts"],
      durations: durations({
        "bad.test.ts": {
          durationMs: Number.NaN,
          hostSlowdown: 1,
        },
        "zero.test.ts": { durationMs: 0, hostSlowdown: 1 },
        "slow.test.ts": { durationMs: 12_000, hostSlowdown: 0.5 },
      }),
      workers: 1,
      hostSlowdown: 0.5,
    });
    expect(result.recorded).toBe(1);
    expect(result.unknown).toBe(2);
    // slowdown clamps to 1; the recorded 12s joins two unknown defaults (60s each).
    expect(result.expectedWallMs).toBe(12_000 + 60_000 + 60_000);
    expect(part(result.budget, "hostSpeed")).toBe("1.00x");
  });

  it("honors explicit formula parts when given", () => {
    const result = computeSuiteLimit({
      tests: ["a.test.ts"],
      durations: emptyTestDurations(),
      workers: 1,
      hostSlowdown: 2,
      unknownDefaultMs: 5_000,
      repeatRoom: 3,
      safetyMargin: 2,
      overheadMs: 4_000,
    });
    // expected = 5s * 2 = 10s; limit = 10s * 2 * 3 + 4s = 64s.
    expect(result.expectedWallMs).toBe(10_000);
    expect(result.limitMs).toBe(64_000);
    expect(part(result.budget, "unknownDefault")).toBe("5s");
    expect(part(result.budget, "repeatRoom")).toBe("3x");
    expect(part(result.budget, "safetyMargin")).toBe("2x");
    expect(part(result.budget, "overhead")).toBe("4s");
  });
});

describe("expectedFileDurationMs", () => {
  it("normalizes recorded slowdown, scales to current slowdown, and falls back when unknown", () => {
    const recorded = durations({
      "test/a.test.ts": { durationMs: 20_000, hostSlowdown: 2 },
    });
    expect(expectedFileDurationMs("./test/a.test.ts", recorded, 3)).toBe(
      30_000,
    );
    expect(expectedFileDurationMs("test/a.test.ts", recorded, 0.5)).toBe(
      10_000,
    );
    expect(
      expectedFileDurationMs("test/missing.test.ts", recorded, 2, 10_000),
    ).toBe(20_000);
    expect(expectedFileDurationMs("test/missing.test.ts", recorded, 1)).toBe(
      UNKNOWN_TEST_DEFAULT_MS,
    );
  });
});
