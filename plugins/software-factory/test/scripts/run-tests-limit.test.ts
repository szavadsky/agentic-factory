import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  encodeRunBudget,
  runWaitsMs,
  RUN_BUDGET_ENV,
  RUN_WAITS_PATH_ENV,
  type RunBudget,
} from "../../src/core/run-budget.js";
import {
  HOST_SPEED_MEASUREMENT_ENV,
  HOST_SPEED_PATH_ENV,
} from "../../src/core/host-speed.js";
import { hostSpeed } from "../helpers/host-speed.js";
import {
  readTestDurations,
  TEST_DURATIONS_PATH_ENV,
  testDurationsPath,
  writeTestDurations,
} from "../../src/core/test-durations.js";
import { GATE_DEADLINE_ENV } from "../../src/kernel/gates-deadline.js";
import { resolveRunWall } from "../../scripts/run-tests-limit.js";
import { makeTmp } from "../helpers/tmp.js";

const PACKAGE = path.resolve(import.meta.dir, "../..");
const RUNNER = path.join(PACKAGE, "scripts", "run-tests.ts");

function writePassingTest(root: string, name: string): void {
  fs.writeFileSync(
    path.join(root, name),
    `import { expect, it } from "bun:test";\nit("passes", () => {\n  expect(1).toBe(1);\n});\n`,
  );
}

function runnerEnv(
  root: string,
  extra: Record<string, string | undefined>,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    FACTORY_JUNIT_PATH: undefined,
    FACTORY_FLAKE_PATH: undefined,
    FACTORY_RUN_CONDITIONS_PATH: undefined,
    FACTORY_SUITE_TIMEOUT_SEC: undefined,
    [GATE_DEADLINE_ENV]: undefined,
    [HOST_SPEED_PATH_ENV]: undefined,
    [HOST_SPEED_MEASUREMENT_ENV]: JSON.stringify(hostSpeed(1)),
    [RUN_BUDGET_ENV]: undefined,
    [RUN_WAITS_PATH_ENV]: undefined,
    [TEST_DURATIONS_PATH_ENV]: undefined,
    FACTORY_TEST_SLOTS: "1",
    FACTORY_GATE_CPUS: "1",
    FACTORY_TEST_SLOT_HELD: "1",
    FACTORY_TEST_SLOT_DIR: path.join(root, "slots"),
    ...extra,
  };
  return env;
}

function runRunner(
  root: string,
  args: string[],
  extra: Record<string, string | undefined> = {},
) {
  const result = spawnSync(process.execPath, [RUNNER, ...args], {
    cwd: root,
    encoding: "utf8",
    env: runnerEnv(root, extra),
  });
  return {
    code: result.status ?? -1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    output: `${result.stdout ?? ""}${result.stderr ?? ""}`,
  };
}

describe("computed run limit in the tests runner", () => {
  it("persists finished durations and uses them on the next run", () => {
    const root = makeTmp("run-tests-limit-store-");
    writePassingTest(root, "a.test.ts");
    writePassingTest(root, "b.test.ts");
    writeTestDurations(testDurationsPath(root), {
      version: 1,
      files: {
        "a.test.ts": { durationMs: 5_000, hostSlowdown: 2 },
      },
    });

    const first = runRunner(root, ["a.test.ts", "b.test.ts"], {
      [HOST_SPEED_MEASUREMENT_ENV]: JSON.stringify(hostSpeed(2)),
    });
    expect(first.code).toBe(0);
    expect(first.stderr).toContain(
      "tests gate: run budget 405s (selected=2 recorded=1 unknown=1 unknownDefault=60s expected=125s workers=1 hostSpeed=2.00x safetyMargin=1.5x repeatRoom=2x overhead=30s)",
    );

    const saved = readTestDurations(testDurationsPath(root));
    expect(Object.keys(saved.files).sort()).toEqual(["a.test.ts", "b.test.ts"]);
    for (const file of ["a.test.ts", "b.test.ts"]) {
      expect(saved.files[file]?.durationMs).toBeGreaterThan(0);
      expect(saved.files[file]?.hostSlowdown).toBe(2);
    }

    const second = runRunner(root, ["a.test.ts", "b.test.ts"], {
      [HOST_SPEED_MEASUREMENT_ENV]: JSON.stringify(hostSpeed(2)),
    });
    expect(second.code).toBe(0);
    expect(second.stderr).toContain("recorded=2 unknown=0");
    expect(second.stderr).not.toContain("unknown=1");
  });

  it("counts a whole suite with no history by the generous default instead of refusing", () => {
    const root = makeTmp("run-tests-limit-no-history-");
    writePassingTest(root, "only.test.ts");
    const run = runRunner(root, ["only.test.ts"]);
    expect(run.code).toBe(0);
    expect(run.stderr).toContain(
      "tests gate: run budget 210s (selected=1 recorded=0 unknown=1 unknownDefault=60s expected=60s workers=1 hostSpeed=1.00x safetyMargin=1.5x repeatRoom=2x overhead=30s)",
    );
    expect(fs.existsSync(testDurationsPath(root))).toBe(true);
  });

  it("uses and prints a run budget handed down by the gate", () => {
    const root = makeTmp("run-tests-limit-handed-");
    writePassingTest(root, "only.test.ts");
    const handed: RunBudget = {
      version: 1,
      limitMs: 600_000,
      parts: [
        { name: "handed", value: "yes" },
        { name: "unknown", value: "7" },
      ],
    };
    const run = runRunner(root, ["only.test.ts"], {
      [RUN_BUDGET_ENV]: encodeRunBudget(handed),
    });
    expect(run.code).toBe(0);
    expect(run.stderr).toContain(
      "tests gate: run budget 600s (handed=yes unknown=7)",
    );
  });

  it("fails loudly on a malformed handed run budget before starting bun", () => {
    const root = makeTmp("run-tests-limit-bad-budget-");
    writePassingTest(root, "only.test.ts");
    const run = runRunner(root, ["only.test.ts"], {
      [RUN_BUDGET_ENV]: "{not json",
    });
    expect(run.code).toBe(1);
    expect(run.stderr).toContain("tests gate: run budget is not JSON");
    expect(run.output).not.toContain("bun test v");
  });

  it("records its slot wait in the shared wait log handed down by the gate", () => {
    const root = makeTmp("run-tests-limit-waits-");
    writePassingTest(root, "only.test.ts");
    const waitsPath = path.join(root, "waits.jsonl");
    const run = runRunner(root, ["only.test.ts"], {
      FACTORY_TEST_SLOT_HELD: undefined,
      [RUN_BUDGET_ENV]: encodeRunBudget({
        version: 1,
        limitMs: 600_000,
        parts: [{ name: "handed", value: "yes" }],
      }),
      [RUN_WAITS_PATH_ENV]: waitsPath,
    });
    expect(run.code).toBe(0);
    const phases = fs
      .readFileSync(waitsPath, "utf8")
      .trim()
      .split("\n")
      .map((line) => (JSON.parse(line) as { phase: string }).phase);
    expect(phases).toEqual(["start", "end"]);
  });

  it("reads and records durations through the handed store path", () => {
    const root = makeTmp("run-tests-limit-shared-store-");
    writePassingTest(root, "only.test.ts");
    const store = path.join(root, "shared", "durations.json");
    fs.mkdirSync(path.dirname(store), { recursive: true });
    writeTestDurations(store, {
      version: 1,
      files: {
        "only.test.ts": { durationMs: 1000, hostSlowdown: 1 },
      },
    });

    const run = runRunner(root, ["only.test.ts"], {
      [TEST_DURATIONS_PATH_ENV]: store,
      [HOST_SPEED_MEASUREMENT_ENV]: JSON.stringify(hostSpeed(1)),
    });
    expect(run.code).toBe(0);
    expect(run.stderr).toContain("recorded=1 unknown=0");
    const saved = readTestDurations(store);
    expect(saved.files["only.test.ts"]?.durationMs).toBeGreaterThan(0);
    expect(fs.existsSync(testDurationsPath(root))).toBe(false);
  });

  it("excludes a test's lease wait from the handed run budget", () => {
    const root = makeTmp("run-tests-limit-wait-");
    const waitsPath = path.join(root, "waits.jsonl");
    fs.writeFileSync(waitsPath, "");
    const budgetModule = pathToFileURL(
      path.resolve(import.meta.dir, "../../src/core/run-budget.ts"),
    ).href;
    fs.writeFileSync(
      path.join(root, "wait.test.ts"),
      [
        'import { expect, it } from "bun:test";',
        `import { beginRunWait } from ${JSON.stringify(budgetModule)};`,
        'it("waits past the run budget", async () => {',
        "  const end = beginRunWait();",
        "  try { await Bun.sleep(3_000); } finally { end(); }",
        "  expect(1).toBe(1);",
        "});",
        "",
      ].join("\n"),
    );
    const run = runRunner(root, ["wait.test.ts"], {
      [RUN_BUDGET_ENV]: encodeRunBudget({
        version: 1,
        limitMs: 2_500,
        parts: [{ name: "handed", value: "yes" }],
      }),
      [RUN_WAITS_PATH_ENV]: waitsPath,
    });
    expect(run.code).toBe(0);
    expect(run.stderr).toContain("tests gate: queue wait");
    expect(run.stderr).not.toContain("suite deadline");
    expect(runWaitsMs(waitsPath)).toBeGreaterThanOrEqual(2_900);
  });

  it("keeps a non-multiple-of-1000 computed limit exact without a gate deadline", () => {
    const root = makeTmp("run-tests-limit-exact-");
    writePassingTest(root, "only.test.ts");
    const store = path.join(root, "durations.json");
    writeTestDurations(store, {
      version: 1,
      files: {
        "only.test.ts": { durationMs: 556, hostSlowdown: 1 },
      },
    });

    const options = {
      packageDir: root,
      cwd: root,
      forwarded: ["only.test.ts"],
      expectedFiles: undefined,
      sweepingPackage: false,
      workers: 1,
      hostSlowdown: 1.1991,
      env: { [TEST_DURATIONS_PATH_ENV]: store },
      nowMs: 1_000_000,
    };

    const uncapped = resolveRunWall(options);
    expect(uncapped.budget.limitMs).toBe(32_001);
    expect(
      uncapped.budget.parts.some((part) => part.name === "gateDeadlineCap"),
    ).toBe(false);

    const capped = resolveRunWall({
      ...options,
      env: {
        ...options.env,
        [GATE_DEADLINE_ENV]: String(1_020_000),
      },
    });
    expect(capped.budget.limitMs).toBe(20_000);
    expect(
      capped.budget.parts.find((part) => part.name === "gateDeadlineCap")
        ?.value,
    ).toBe("20s");
  });
});
