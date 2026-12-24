import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  RETRY_BOUND_SEC,
  retryDeadlineAt,
} from "../../scripts/run-tests-wall.js";
import { parseJunit } from "../../src/core/checks/junit.js";
import { runProcess } from "../../src/core/proc.js";
import { GATE_DEADLINE_ENV } from "../../src/kernel/gates-deadline.js";
import { hostFault } from "../../src/kernel/infra-gates.js";
import { makeTmp } from "../helpers/tmp.js";

const RUNNER = path.resolve(import.meta.dir, "../../scripts/run-tests.ts");

/** How long after its exported deadline the simulated gate kill lands. */
const KILL_LAG_SEC = 1;

describe("retryDeadlineAt", () => {
  const boundMs = RETRY_BOUND_SEC * 1000;

  it("gives the retry its fixed bound when the sweep left more wall", () => {
    expect(retryDeadlineAt(1000, 1000 + boundMs * 5)).toBe(1000 + boundMs);
  });

  it("never passes the run's wall", () => {
    expect(retryDeadlineAt(1000, 1000 + boundMs / 2)).toBe(1000 + boundMs / 2);
  });

  it("leaves an unbounded run's retry unbounded", () => {
    expect(retryDeadlineAt(1000, Number.POSITIVE_INFINITY)).toBe(
      Number.POSITIVE_INFINITY,
    );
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
        'it("fails fast once then hangs on retry", async () => {',
        "  if (fs.existsSync(marker)) {",
        "    fs.rmSync(marker);",
        "    expect(1).toBe(2);",
        "  }",
        "  await new Promise((resolve) => setTimeout(resolve, 60_000));",
        "});",
      ],
      "late-flake.test.ts": [
        'const marker = path.join(import.meta.dir, "late-flake.marker");',
        'it("recovers on the retry", async () => {',
        "  await new Promise((resolve) => setTimeout(resolve, 3_000));",
        "  if (fs.existsSync(marker)) {",
        "    fs.rmSync(marker);",
        "    expect(1).toBe(2);",
        "  }",
        "});",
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

  afterAll(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  /** The ambient gate's wall and reports must not reach the nested runner. */
  function runnerEnv(
    env: Record<string, string>,
  ): Record<string, string | undefined> {
    return {
      FACTORY_JUNIT_PATH: undefined,
      FACTORY_FLAKE_PATH: undefined,
      FACTORY_RUN_CONDITIONS_PATH: undefined,
      FACTORY_SUITE_TIMEOUT_SEC: undefined,
      [GATE_DEADLINE_ENV]: undefined,
      // Nested run: a killed case's slot claim must not queue the next one.
      FACTORY_TEST_SLOT_HELD: "1",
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

  it("names a case that hit its hang bound as a red, not a timeout", async () => {
    const res = await runAsGate("hang-bound.test.ts", 60);
    expect(hostFault(res)).toBeUndefined();
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("hits its hang bound");
    expect(res.stderr).not.toContain("deadline");
  });

  it("never runs the retry past the wall it was given", () => {
    fs.writeFileSync(path.join(root, "retry-hangs.marker"), "once\n");
    const result = runRunner("retry-hangs.test.ts", {
      FACTORY_SUITE_TIMEOUT_SEC: "8",
    });
    expect(result.code).toBe(1);
    expect(result.stderr).toMatch(
      /tests gate: retry deadline \d+(?:\.\d+)?s exceeded \(suite timeout 8s; retrying: retry-hangs\.test\.ts\)/,
    );
    expect(result.stderr).not.toContain("suite deadline");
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

  it("fails a persistent red on the merits and retries it only once", () => {
    const report = path.join(root, "persistent.junit.xml");
    const result = runRunner("persistent.test.ts", {
      FACTORY_SUITE_TIMEOUT_SEC: "30",
      FACTORY_JUNIT_PATH: report,
    });
    expect(result.code).toBe(1);
    expect(
      result.output.match(/re-running 1 failed file\(s\) once/g),
    ).toHaveLength(1);
    expect(result.stderr).not.toContain("deadline");
    const parsed = parseJunit(fs.readFileSync(report, "utf8"));
    expect(parsed.cases.filter((c) => c.status === "fail")).toHaveLength(1);
  });
});
