import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { HOST_SPEED_MEASUREMENT_ENV } from "../../src/core/host-speed.js";
import { hostSpeed } from "../helpers/host-speed.js";
import {
  TEST_DURATIONS_PATH_ENV,
  TIMING_CONCERNS_PATH_ENV,
  flowKey,
  parseTimingConcerns,
  readTestDurations,
  writeTestDurations,
} from "../../src/core/test-durations.js";
import { makeTmp } from "../helpers/tmp.js";

const PACKAGE = path.resolve(import.meta.dir, "../..");
const RUNNER = path.join(PACKAGE, "scripts", "run-tests.ts");

function runRunner(
  root: string,
  args: string[],
  extra: Record<string, string | undefined> = {},
) {
  const result = spawnSync(process.execPath, [RUNNER, ...args], {
    cwd: root,
    encoding: "utf8",
    env: {
      ...process.env,
      FACTORY_JUNIT_PATH: undefined,
      FACTORY_FLAKE_PATH: undefined,
      FACTORY_RUN_CONDITIONS_PATH: undefined,
      FACTORY_SUITE_TIMEOUT_SEC: undefined,
      FACTORY_GATE_DEADLINE_AT_MS: undefined,
      [TIMING_CONCERNS_PATH_ENV]: undefined,
      [HOST_SPEED_MEASUREMENT_ENV]: JSON.stringify(hostSpeed(1)),
      FACTORY_TEST_SLOTS: "1",
      FACTORY_GATE_CPUS: "1",
      FACTORY_TEST_SLOT_HELD: "1",
      FACTORY_TEST_SLOT_DIR: path.join(root, "slots"),
      ...extra,
    },
  });
  return {
    code: result.status ?? -1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

describe("end-to-end flow timing concerns in the tests runner", () => {
  it("records passing e2e flow durations with host speed and strips the concern path from nested tests", () => {
    const root = makeTmp("run-tests-e2e-record-");
    const store = path.join(root, "store", "durations.json");
    const concerns = path.join(root, "out", "timing-concerns.json");
    fs.writeFileSync(
      path.join(root, "flow-e2e.test.ts"),
      [
        'import { expect, it } from "bun:test";',
        'it("completes flow and hides concern path", () => {',
        `  expect(process.env.${TIMING_CONCERNS_PATH_ENV}).toBeUndefined();`,
        "});",
        'it.skip("skipped flow", () => {});',
        "",
      ].join("\n"),
    );

    const run = runRunner(root, ["flow-e2e.test.ts"], {
      [TEST_DURATIONS_PATH_ENV]: store,
      [TIMING_CONCERNS_PATH_ENV]: concerns,
      [HOST_SPEED_MEASUREMENT_ENV]: JSON.stringify(hostSpeed(2.5)),
    });
    expect(run.code).toBe(0);
    expect(fs.existsSync(concerns)).toBe(false);

    const saved = readTestDurations(store);
    const key = flowKey(
      "flow-e2e.test.ts",
      "completes flow and hides concern path",
    );
    expect(saved.flows?.[key]).toHaveLength(1);
    expect(saved.flows?.[key]?.[0]?.hostSlowdown).toBe(2.5);
    expect(saved.flows?.[key]?.[0]?.durationMs).toBeGreaterThan(0);
    expect(
      saved.flows?.[flowKey("flow-e2e.test.ts", "skipped flow")],
    ).toBeUndefined();
  });

  it("raises a timing concern without failing the run on slowdown beyond usual spread, and clears stale concerns", () => {
    const root = makeTmp("run-tests-e2e-slowdown-");
    const store = path.join(root, "durations.json");
    const concerns = path.join(root, "timing-concerns.json");
    fs.writeFileSync(
      path.join(root, "flow-e2e.test.ts"),
      [
        'import { expect, it } from "bun:test";',
        'it("runs flow", async () => {',
        "  await Bun.sleep(150);",
        "  expect(true).toBe(true);",
        "});",
        "",
      ].join("\n"),
    );
    const key = flowKey("flow-e2e.test.ts", "runs flow");
    writeTestDurations(store, {
      version: 1,
      files: {},
      flows: {
        [key]: [
          { durationMs: 20, hostSlowdown: 1 },
          { durationMs: 21, hostSlowdown: 1 },
          { durationMs: 19, hostSlowdown: 1 },
        ],
      },
    });

    const slow = runRunner(root, ["flow-e2e.test.ts"], {
      [TEST_DURATIONS_PATH_ENV]: store,
      [TIMING_CONCERNS_PATH_ENV]: concerns,
      [HOST_SPEED_MEASUREMENT_ENV]: JSON.stringify(hostSpeed(1)),
    });
    expect(slow.code).toBe(0);
    expect(slow.stderr).toContain("tests gate: e2e timing concern:");
    expect(slow.stderr).toContain(key);
    const parsed = parseTimingConcerns(fs.readFileSync(concerns, "utf8"));
    expect(parsed).toHaveLength(1);
    expect(parsed[0]?.flow).toBe(key);
    expect(parsed[0]?.normalizedMs).toBeGreaterThan(parsed[0]!.thresholdMs);

    // On a host slow enough that the normalized duration stays within baseline,
    // the stale concerns file is cleared and no concern is emitted.
    writeTestDurations(store, {
      version: 1,
      files: {},
      flows: {
        [key]: [
          { durationMs: 20, hostSlowdown: 1 },
          { durationMs: 21, hostSlowdown: 1 },
          { durationMs: 19, hostSlowdown: 1 },
        ],
      },
    });
    const compensated = runRunner(root, ["flow-e2e.test.ts"], {
      [TEST_DURATIONS_PATH_ENV]: store,
      [TIMING_CONCERNS_PATH_ENV]: concerns,
      [HOST_SPEED_MEASUREMENT_ENV]: JSON.stringify(hostSpeed(10)),
    });
    expect(compensated.code).toBe(0);
    expect(compensated.stderr).not.toContain("tests gate: e2e timing concern:");
    expect(fs.existsSync(concerns)).toBe(false);
  });

  it("ignores non-e2e test files for flow duration history", () => {
    const root = makeTmp("run-tests-non-e2e-");
    const store = path.join(root, "durations.json");
    fs.writeFileSync(
      path.join(root, "unit.test.ts"),
      'import { expect, it } from "bun:test";\nit("passes", () => { expect(1).toBe(1); });\n',
    );
    const run = runRunner(root, ["unit.test.ts"], {
      [TEST_DURATIONS_PATH_ENV]: store,
    });
    expect(run.code).toBe(0);
    expect(readTestDurations(store).flows).toBeUndefined();
  });
});
