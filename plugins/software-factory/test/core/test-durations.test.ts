import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  FLOW_HISTORY_MAX_SAMPLES,
  FLOW_SLOWDOWN_MIN_SAMPLES,
  TEST_DURATIONS_PATH_ENV,
  emptyTestDurations,
  evaluateFlowSlowdown,
  flowKey,
  formatFlowSlowdownConcern,
  isE2eTestFile,
  normalizeTestFile,
  parseTimingConcerns,
  readTestDurations,
  recordFlowTimings,
  recordTestTimings,
  resolveTestDurationsPath,
  testDurationsPath,
  writeTestDurations,
} from "../../src/core/test-durations.js";
import { makeTmp } from "../helpers/tmp.js";

function git(args: string[], cwd: string): void {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
  }
}

describe("test duration persistence", () => {
  it("shares one store across worktrees of a repo and separates unrelated packages", () => {
    const root = makeTmp("test-durations-path-");
    const repo = path.join(root, "repo");
    const worktree = path.join(root, "worktree");
    const elsewhere = path.join(root, "elsewhere");
    fs.mkdirSync(path.join(repo, "plugins", "pkg"), { recursive: true });
    fs.mkdirSync(worktree, { recursive: true });
    fs.mkdirSync(elsewhere, { recursive: true });
    git(["init", "-q"], repo);
    git(["config", "user.name", "Test"], repo);
    git(["config", "user.email", "test@example.com"], repo);
    fs.writeFileSync(path.join(repo, "README.md"), "fixture\n");
    git(["add", "README.md"], repo);
    git(["commit", "-q", "-m", "base"], repo);
    git(["worktree", "add", "-q", "-b", "task", worktree], repo);
    fs.mkdirSync(path.join(worktree, "plugins", "pkg"), { recursive: true });

    const mainStore = testDurationsPath(path.join(repo, "plugins", "pkg"));
    const worktreeStore = testDurationsPath(
      path.join(worktree, "plugins", "pkg"),
    );
    expect(worktreeStore).toBe(mainStore);
    expect(testDurationsPath(elsewhere)).not.toBe(mainStore);
    expect(testDurationsPath(path.join(repo, "other"))).not.toBe(mainStore);
  });

  it("merges Bun's timing file into the store with the run's host slowdown", () => {
    const root = makeTmp("test-durations-store-");
    const store = path.join(root, "durations.json");
    const timings = path.join(root, "timings.json");
    writeTestDurations(store, {
      version: 1,
      files: { "old.test.ts": { durationMs: 5_000, hostSlowdown: 1 } },
    });
    fs.writeFileSync(
      timings,
      JSON.stringify({
        version: 1,
        files: {
          "./test/a.test.ts": 1234,
          "test/b.test.ts": 0,
          "test/c.test.ts": "bad",
          "test/d.test.ts": -5,
        },
      }),
    );

    expect(
      recordTestTimings({
        storePath: store,
        timingsPath: timings,
        hostSlowdown: 2.5,
      }),
    ).toBe(2);
    const saved = readTestDurations(store);
    expect(saved.files["old.test.ts"]).toEqual({
      durationMs: 5_000,
      hostSlowdown: 1,
    });
    expect(saved.files["test/a.test.ts"]).toEqual({
      durationMs: 1234,
      hostSlowdown: 2.5,
    });
    expect(saved.files["test/b.test.ts"]).toEqual({
      durationMs: 1,
      hostSlowdown: 2.5,
    });
    expect(saved.files["test/c.test.ts"]).toBeUndefined();
    expect(saved.files["test/d.test.ts"]).toBeUndefined();
    expect(normalizeTestFile(".\\test\\a.test.ts")).toBe("test/a.test.ts");
  });

  it("reads a missing store as empty history and rejects malformed JSON", () => {
    const root = makeTmp("test-durations-read-");
    expect(readTestDurations(path.join(root, "absent.json"))).toEqual(
      emptyTestDurations(),
    );
    const bad = path.join(root, "bad.json");
    fs.writeFileSync(bad, "{not json");
    expect(() => readTestDurations(bad)).toThrow("not JSON");
    const broken = path.join(root, "broken.json");
    fs.writeFileSync(broken, JSON.stringify({ version: 1, files: "nope" }));
    expect(() => readTestDurations(broken)).toThrow("files object");
    const mixed = path.join(root, "mixed.json");
    fs.writeFileSync(
      mixed,
      JSON.stringify({
        version: 1,
        files: {
          "ok.test.ts": { durationMs: 10, hostSlowdown: 2 },
          "bad.test.ts": { durationMs: -1, hostSlowdown: 2 },
        },
      }),
    );
    expect(readTestDurations(mixed).files).toEqual({
      "ok.test.ts": { durationMs: 10, hostSlowdown: 2 },
    });
  });

  it("resolves an explicit durations path and falls back on a blank or missing one", () => {
    const root = makeTmp("test-durations-env-");
    const pkg = path.join(root, "pkg");
    fs.mkdirSync(pkg, { recursive: true });

    expect(
      resolveTestDurationsPath(pkg, {
        [TEST_DURATIONS_PATH_ENV]: "  /tmp/custom.json  ",
      }),
    ).toBe("/tmp/custom.json");
    expect(
      resolveTestDurationsPath(pkg, { [TEST_DURATIONS_PATH_ENV]: "   " }),
    ).toBe(testDurationsPath(pkg));
    expect(resolveTestDurationsPath(pkg, {})).toBe(testDurationsPath(pkg));
  });
});

describe("end-to-end flow durations and slowdown detection", () => {
  it("identifies e2e test files and ignores non-e2e files", () => {
    expect(isE2eTestFile("test/cli/e2e.test.ts")).toBe(true);
    expect(isE2eTestFile("./test/harness/sandbox-e2e.test.ts")).toBe(true);
    expect(isE2eTestFile("test\\kernel\\saga-e2e.test.ts")).toBe(true);
    expect(isE2eTestFile("flow-e2e.test.js")).toBe(true);
    expect(isE2eTestFile("test/core/host-speed.test.ts")).toBe(false);
    expect(isE2eTestFile("test/kernel/e2e-helpers.ts")).toBe(false);
    expect(isE2eTestFile("test/cli/canary.test.ts")).toBe(false);
  });

  it("persists only valid e2e flow samples with host speed and caps history", () => {
    const root = makeTmp("flow-durations-persist-");
    const store = path.join(root, "durations.json");
    writeTestDurations(store, {
      version: 1,
      files: { "test/cli/e2e.test.ts": { durationMs: 1000, hostSlowdown: 1 } },
    });

    for (let i = 0; i < FLOW_HISTORY_MAX_SAMPLES + 5; i += 1) {
      recordFlowTimings({
        storePath: store,
        observations: [
          {
            file: "./test/cli/e2e.test.ts",
            name: "init and run",
            durationMs: 1000 + i,
          },
          {
            file: "test/cli/e2e.test.ts",
            name: "zero time",
            durationMs: 0,
          },
          {
            file: "test/cli/e2e.test.ts",
            name: "negative time",
            durationMs: -10,
          },
          {
            file: "test/core/unit.test.ts",
            name: "ignored",
            durationMs: 500,
          },
        ],
        hostSlowdown: 2,
      });
    }

    const saved = readTestDurations(store);
    expect(saved.files["test/cli/e2e.test.ts"]).toEqual({
      durationMs: 1000,
      hostSlowdown: 1,
    });
    const key = flowKey("test/cli/e2e.test.ts", "init and run");
    expect(saved.flows?.[key]).toHaveLength(FLOW_HISTORY_MAX_SAMPLES);
    expect(saved.flows?.[key]?.at(-1)).toEqual({
      durationMs: 1000 + FLOW_HISTORY_MAX_SAMPLES + 4,
      hostSlowdown: 2,
    });
    expect(
      saved.flows?.[flowKey("test/cli/e2e.test.ts", "zero time")]?.[0],
    ).toEqual({
      durationMs: 1,
      hostSlowdown: 2,
    });
    expect(
      saved.flows?.[flowKey("test/cli/e2e.test.ts", "negative time")],
    ).toBeUndefined();
    expect(
      saved.flows?.[flowKey("test/core/unit.test.ts", "ignored")],
    ).toBeUndefined();
  });

  it("waits for minimum samples, respects usual spread, and normalizes by host speed", () => {
    const flow = "test/cli/e2e.test.ts > main flow";
    const warmup = Array.from(
      { length: FLOW_SLOWDOWN_MIN_SAMPLES - 1 },
      () => ({
        durationMs: 1000,
        hostSlowdown: 1,
      }),
    );
    expect(evaluateFlowSlowdown(flow, 10_000, 1, warmup)).toBeUndefined();

    // Identical samples (MAD=0): relative floor (50%) prevents jitter false alarms.
    const tight = [
      { durationMs: 1000, hostSlowdown: 1 },
      { durationMs: 1000, hostSlowdown: 1 },
      { durationMs: 1000, hostSlowdown: 1 },
    ];
    expect(evaluateFlowSlowdown(flow, 1400, 1, tight)).toBeUndefined();
    // 3x wall on a 3x slower host normalizes to 1000ms -> no concern.
    expect(evaluateFlowSlowdown(flow, 3000, 3, tight)).toBeUndefined();
    // 6x wall on a 2x slower host normalizes to 3000ms -> concern!
    const slowed = evaluateFlowSlowdown(flow, 6000, 2, tight);
    expect(slowed).toMatchObject({
      flow,
      durationMs: 6000,
      hostSlowdown: 2,
      normalizedMs: 3000,
      baselineMedianMs: 1000,
      baselineMadMs: 0,
      thresholdMs: 1500,
      sampleCount: 3,
    });
    expect(formatFlowSlowdownConcern(slowed!)).toContain(flow);
    expect(formatFlowSlowdownConcern(slowed!)).toContain("hostSpeed=2.00x");

    // Wide spread: median 1500, MAD 300 -> threshold 1500 + 3*300 = 2400.
    const noisy = [
      { durationMs: 1000, hostSlowdown: 1 },
      { durationMs: 1200, hostSlowdown: 1 },
      { durationMs: 1500, hostSlowdown: 1 },
      { durationMs: 1800, hostSlowdown: 1 },
      { durationMs: 2000, hostSlowdown: 1 },
    ];
    expect(evaluateFlowSlowdown(flow, 2300, 1, noisy)).toBeUndefined();
    expect(evaluateFlowSlowdown(flow, 2500, 1, noisy)?.thresholdMs).toBe(2400);

    // Sub-50ms fast flow: absolute 50ms floor suppresses timer noise.
    const tiny = [
      { durationMs: 10, hostSlowdown: 1 },
      { durationMs: 12, hostSlowdown: 1 },
      { durationMs: 11, hostSlowdown: 1 },
    ];
    expect(evaluateFlowSlowdown(flow, 50, 1, tiny)).toBeUndefined();
    expect(evaluateFlowSlowdown(flow, 80, 1, tiny)?.thresholdMs).toBe(61);
  });

  it("drops malformed flow entries when reading and validates timing concern JSON", () => {
    const root = makeTmp("flow-durations-invalid-");
    const store = path.join(root, "durations.json");
    fs.writeFileSync(
      store,
      JSON.stringify({
        version: 1,
        files: {},
        flows: {
          "a-e2e.test.ts > ok": [
            { durationMs: 100, hostSlowdown: 2 },
            { durationMs: -5, hostSlowdown: 1 },
            "bad",
            { durationMs: 200, hostSlowdown: 0 },
          ],
          "b-e2e.test.ts > empty": "not-an-array",
        },
      }),
    );
    expect(readTestDurations(store).flows).toEqual({
      "a-e2e.test.ts > ok": [
        { durationMs: 100, hostSlowdown: 2 },
        { durationMs: 200, hostSlowdown: 1 },
      ],
    });

    const valid = [
      {
        flow: "a-e2e.test.ts > flow",
        durationMs: 3000,
        hostSlowdown: 1,
        normalizedMs: 3000,
        baselineMedianMs: 1000,
        baselineMadMs: 0,
        thresholdMs: 1500,
        sampleCount: 3,
      },
    ];
    expect(parseTimingConcerns(JSON.stringify(valid))).toEqual(valid);
    expect(() => parseTimingConcerns("{}")).toThrow("JSON array");
    expect(() => parseTimingConcerns('[{"flow":""}]')).toThrow(
      "invalid fields",
    );
  });
});
