import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  computeRetryDeadlineAt,
  DEFAULT_RETRY_HEADROOM_SEC,
  DEFAULT_SUITE_TIMEOUT_SEC,
  formatBudgetSec,
  MAX_RETRY_SHARE,
  planSuiteBudget,
  resolveSuiteBudget,
} from "../../scripts/run-tests-budget.js";
import { GATE_DEADLINE_ENV } from "../../src/kernel/gates-deadline.js";
import { parseJunit } from "../../src/core/checks/junit.js";
import { makeTmp } from "../helpers/tmp.js";

const RUNNER = path.resolve(import.meta.dir, "../../scripts/run-tests.ts");

function runnerEnv(env: Record<string, string> = {}): NodeJS.ProcessEnv {
  const result = { ...process.env };
  delete result.FACTORY_JUNIT_PATH;
  delete result.FACTORY_FLAKE_PATH;
  delete result.FACTORY_GATE_CPUS;
  delete result.FACTORY_SUITE_TIMEOUT_SEC;
  delete result.FACTORY_GATE_DEADLINE_AT_MS;
  delete result.FACTORY_TEST_SLOT_HELD;
  return { ...result, ...env };
}

function runRunner(
  cwd: string,
  args: string[],
  env: Record<string, string> = {},
): { code: number; stdout: string; stderr: string; output: string } {
  const result = spawnSync(process.execPath, [RUNNER, ...args], {
    cwd,
    encoding: "utf8",
    env: runnerEnv(env),
  });
  const stdout = result.stdout ?? "";
  const stderr = result.stderr ?? "";
  return {
    code: result.status ?? -1,
    stdout,
    stderr,
    output: `${stdout}${stderr}`,
  };
}

describe("planSuiteBudget", () => {
  it("leaves unbounded runs without sweep, retry, or outer deadlines", () => {
    expect(
      planSuiteBudget({
        suiteTimeoutSec: Number.POSITIVE_INFINITY,
        externalTimeout: false,
      }),
    ).toEqual({
      suiteTimeoutSec: Number.POSITIVE_INFINITY,
      externalTimeout: false,
      sweepTimeoutSec: Number.POSITIVE_INFINITY,
      retryHeadroomSec: Number.POSITIVE_INFINITY,
      outerTimeoutSec: Number.POSITIVE_INFINITY,
    });
  });

  it("keeps the default --suite green sweep bound unchanged and adds retry headroom", () => {
    const budget = planSuiteBudget({
      suiteTimeoutSec: DEFAULT_SUITE_TIMEOUT_SEC,
      externalTimeout: false,
    });
    expect(budget.sweepTimeoutSec).toBe(DEFAULT_SUITE_TIMEOUT_SEC);
    expect(budget.retryHeadroomSec).toBe(DEFAULT_RETRY_HEADROOM_SEC);
    expect(budget.outerTimeoutSec).toBe(
      DEFAULT_SUITE_TIMEOUT_SEC + DEFAULT_RETRY_HEADROOM_SEC,
    );
  });

  it("reserves full default headroom inside large external suite timeouts", () => {
    for (const total of [900, 1800]) {
      const budget = planSuiteBudget({
        suiteTimeoutSec: total,
        externalTimeout: true,
      });
      expect(budget.retryHeadroomSec).toBe(DEFAULT_RETRY_HEADROOM_SEC);
      expect(budget.sweepTimeoutSec).toBe(total - DEFAULT_RETRY_HEADROOM_SEC);
      expect(budget.outerTimeoutSec).toBe(total);
      expect(budget.sweepTimeoutSec + budget.retryHeadroomSec).toBe(total);
    }
  });

  it("caps reserved retry headroom at MAX_RETRY_SHARE for small external timeouts", () => {
    for (const total of [12, 4, 1, 0.001]) {
      const budget = planSuiteBudget({
        suiteTimeoutSec: total,
        externalTimeout: true,
      });
      expect(budget.retryHeadroomSec).toBeCloseTo(total * MAX_RETRY_SHARE, 10);
      expect(budget.sweepTimeoutSec).toBeCloseTo(
        total * (1 - MAX_RETRY_SHARE),
        10,
      );
      expect(budget.outerTimeoutSec).toBe(total);
    }
  });

  it("formats fractional and integer seconds cleanly", () => {
    expect(formatBudgetSec(780)).toBe("780");
    expect(formatBudgetSec(0.75)).toBe("0.75");
    expect(formatBudgetSec(0.00025)).toBe("0.00025");
  });
});

describe("computeRetryDeadlineAt", () => {
  it("gives retry its full reserved headroom when sweep finishes near its budget", () => {
    const started = 1000;
    const outerDeadlineAt = started + 900_000;
    const retryStarted = started + 779_000;
    expect(computeRetryDeadlineAt(retryStarted, 120, outerDeadlineAt)).toBe(
      retryStarted + 120_000,
    );
  });

  it("caps retry at the outer deadline if sweep overshoots its budget", () => {
    const started = 1000;
    const outerDeadlineAt = started + 900_000;
    const retryStarted = started + 785_000;
    expect(computeRetryDeadlineAt(retryStarted, 120, outerDeadlineAt)).toBe(
      outerDeadlineAt,
    );
  });

  it("keeps retry bounded to its headroom when sweep finishes early", () => {
    const started = 1000;
    const outerDeadlineAt = started + 900_000;
    const retryStarted = started + 300_000;
    expect(computeRetryDeadlineAt(retryStarted, 120, outerDeadlineAt)).toBe(
      retryStarted + 120_000,
    );
  });

  it("returns outerDeadlineAt when headroom is unbounded", () => {
    expect(
      computeRetryDeadlineAt(
        1000,
        Number.POSITIVE_INFINITY,
        Number.POSITIVE_INFINITY,
      ),
    ).toBe(Number.POSITIVE_INFINITY);
  });
});

describe("resolveSuiteBudget", () => {
  const now = 1_700_000_000_000;
  const started = 1000;
  const at = (offsetSec: number) => String(now + offsetSec * 1000);

  it("clamps an external timeout to the remaining gate deadline after slot wait", () => {
    const { budget, sweepDeadlineAt, outerDeadlineAt } = resolveSuiteBudget(
      started,
      "fast",
      {
        FACTORY_SUITE_TIMEOUT_SEC: "900",
        [GATE_DEADLINE_ENV]: at(500),
      },
      now,
    );
    expect(budget).toMatchObject({
      suiteTimeoutSec: 500,
      externalTimeout: true,
      sweepTimeoutSec: 380,
      retryHeadroomSec: 120,
      outerTimeoutSec: 500,
    });
    expect(sweepDeadlineAt).toBe(started + 380_000);
    expect(outerDeadlineAt).toBe(started + 500_000);
  });

  it("reserves retry headroom inside the remaining gate deadline when a default --suite run would spill past it", () => {
    const { budget } = resolveSuiteBudget(
      started,
      "fast",
      { [GATE_DEADLINE_ENV]: at(650) },
      now,
    );
    expect(budget).toMatchObject({
      suiteTimeoutSec: 650,
      externalTimeout: true,
      sweepTimeoutSec: 530,
      retryHeadroomSec: 120,
      outerTimeoutSec: 650,
    });
  });

  it("keeps the default green sweep bound when the gate deadline leaves enough wall for retry headroom", () => {
    const { budget } = resolveSuiteBudget(
      started,
      "fast",
      { [GATE_DEADLINE_ENV]: at(DEFAULT_SUITE_TIMEOUT_SEC + 300) },
      now,
    );
    expect(budget).toMatchObject({
      suiteTimeoutSec: DEFAULT_SUITE_TIMEOUT_SEC,
      externalTimeout: false,
      sweepTimeoutSec: DEFAULT_SUITE_TIMEOUT_SEC,
      retryHeadroomSec: 120,
      outerTimeoutSec: DEFAULT_SUITE_TIMEOUT_SEC + 120,
    });
  });

  it("keeps a tighter external timeout over a larger gate deadline", () => {
    const { budget } = resolveSuiteBudget(
      started,
      "fast",
      {
        FACTORY_SUITE_TIMEOUT_SEC: "300",
        [GATE_DEADLINE_ENV]: at(700),
      },
      now,
    );
    expect(budget).toMatchObject({
      suiteTimeoutSec: 300,
      externalTimeout: true,
      sweepTimeoutSec: 225,
      retryHeadroomSec: 75,
      outerTimeoutSec: 300,
    });
  });

  it("floors an already-expired gate deadline at 0.001s with bounded retry share", () => {
    const { budget } = resolveSuiteBudget(
      started,
      "fast",
      { [GATE_DEADLINE_ENV]: at(-30) },
      now,
    );
    expect(budget.externalTimeout).toBe(true);
    expect(budget.outerTimeoutSec).toBe(0.001);
    expect(budget.retryHeadroomSec).toBeCloseTo(0.00025, 10);
    expect(budget.sweepTimeoutSec).toBeCloseTo(0.00075, 10);
  });
});

describe("tests gate retry headroom", () => {
  let root: string;
  let slotDir: string;

  beforeAll(() => {
    root = makeTmp("run-tests-headroom-");
    slotDir = makeTmp("run-tests-headroom-slots-");
    fs.writeFileSync(
      path.join(root, "late-flake.test.ts"),
      [
        'import { expect, it } from "bun:test";',
        'import fs from "node:fs";',
        'import path from "node:path";',
        'const marker = path.join(import.meta.dir, "late-flake.marker");',
        'it("recovers inside reserved headroom after a slow sweep", async () => {',
        "  if (fs.existsSync(marker)) {",
        "    fs.rmSync(marker);",
        "    await new Promise((resolve) => setTimeout(resolve, 9_500));",
        "    expect(1).toBe(2);",
        "    return;",
        "  }",
        "  await new Promise((resolve) => setTimeout(resolve, 3_000));",
        "  expect(1).toBe(1);",
        "});",
        "",
      ].join("\n"),
    );
    fs.writeFileSync(
      path.join(root, "retry-hangs.test.ts"),
      [
        'import { expect, it } from "bun:test";',
        'import fs from "node:fs";',
        'import path from "node:path";',
        'const marker = path.join(import.meta.dir, "retry-hangs.marker");',
        'it("fails fast once then hangs on retry", async () => {',
        "  if (fs.existsSync(marker)) {",
        "    fs.rmSync(marker);",
        "    expect(1).toBe(2);",
        "    return;",
        "  }",
        "  await new Promise((resolve) => setTimeout(resolve, 15_000));",
        "});",
        "",
      ].join("\n"),
    );
    fs.writeFileSync(
      path.join(root, "persistent.test.ts"),
      [
        'import { expect, it } from "bun:test";',
        'it("always fails", () => {',
        "  expect(1).toBe(2);",
        "});",
        "",
      ].join("\n"),
    );
  });

  afterAll(() => {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(slotDir, { recursive: true, force: true });
  });

  it("recovers a flake in reserved retry headroom after a sweep consumes most of its budget", () => {
    // External 16s suite timeout -> 12s sweep budget + 4s retry headroom.
    // Sweep takes ~9.5s (leaving only ~2.5s of sweep budget) and fails once;
    // retry takes ~3.0s — strictly more than leftover sweep time, yet inside
    // the 4s reserved headroom and 16s outer timeout.
    fs.writeFileSync(path.join(root, "late-flake.marker"), "once\n");
    const report = path.join(root, "late-flake.junit.xml");
    const flakes = path.join(root, "late-flake.flakes.json");
    const result = runRunner(root, ["late-flake.test.ts"], {
      FACTORY_SUITE_TIMEOUT_SEC: "16",
      FACTORY_JUNIT_PATH: report,
      FACTORY_FLAKE_PATH: flakes,
      FACTORY_TEST_SLOTS: "1",
      FACTORY_TEST_SLOT_DIR: slotDir,
    });
    expect(result.code).toBe(0);
    expect(result.output).toContain("re-running 1 failed file(s) once");
    expect(result.stderr).not.toContain("deadline");
    const xml = fs.readFileSync(report, "utf8");
    expect(parseJunit(xml).suiteFailed).toBe(false);
    expect(
      parseJunit(xml).cases.filter((c) => c.status === "fail"),
    ).toHaveLength(0);
    const records = JSON.parse(fs.readFileSync(flakes, "utf8"));
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ file: "late-flake.test.ts" });
  }, 60_000);

  it("reports retry deadline exhaustion separately when retry exceeds its own headroom", () => {
    // External 8s suite timeout -> 6s sweep budget + 2s retry headroom.
    fs.writeFileSync(path.join(root, "retry-hangs.marker"), "once\n");
    const result = runRunner(root, ["retry-hangs.test.ts"], {
      FACTORY_SUITE_TIMEOUT_SEC: "8",
      FACTORY_TEST_SLOTS: "1",
      FACTORY_TEST_SLOT_DIR: slotDir,
    });
    expect(result.code).not.toBe(0);
    expect(result.output).toContain("re-running 1 failed file(s) once");
    expect(result.stderr).toMatch(
      /tests gate: retry deadline \d+(?:\.\d+)?s exceeded \(suite timeout 8s; retrying: retry-hangs\.test\.ts\)/,
    );
    expect(result.stderr).not.toContain("suite deadline");
  }, 60_000);

  it("fails persistent reds on the merits without timing out and retries only once", () => {
    const report = path.join(root, "persistent.junit.xml");
    const result = runRunner(root, ["persistent.test.ts"], {
      FACTORY_SUITE_TIMEOUT_SEC: "12",
      FACTORY_JUNIT_PATH: report,
      FACTORY_TEST_SLOTS: "1",
      FACTORY_TEST_SLOT_DIR: slotDir,
    });
    expect(result.code).toBe(1);
    const rerunMatches = result.output.match(
      /re-running 1 failed file\(s\) once/g,
    );
    expect(rerunMatches).toHaveLength(1);
    expect(result.stderr).not.toContain("deadline");
    const parsed = parseJunit(fs.readFileSync(report, "utf8"));
    expect(parsed.suiteFailed).toBe(true);
    expect(parsed.cases.filter((c) => c.status === "fail")).toHaveLength(1);
  }, 60_000);
});
