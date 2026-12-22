import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { suiteTimeoutSecFromGateDeadline } from "../../scripts/run-tests-cached-core.js";
import { DEFAULT_SUITE_TIMEOUT_SEC } from "../../scripts/run-tests-budget.js";
import { GATE_DEADLINE_ENV } from "../../src/kernel/gates-deadline.js";
import {
  HIT,
  MISS,
  miniPackage,
  wrapperArgs,
  wrapperEnv,
} from "../helpers/run-tests-cached-fixture.js";
import { makeTmp } from "../helpers/tmp.js";

describe("suiteTimeoutSecFromGateDeadline", () => {
  const now = 1_700_000_000_000;
  const at = (offsetMs: number) => String(now + offsetMs);
  const translate = suiteTimeoutSecFromGateDeadline;

  it("translates remaining gate-deadline time instead of the runner default", () => {
    expect(translate(at(1_800_000), undefined, now)).toBe(1800);
  });

  it("honors a tighter suite timeout over the gate deadline", () => {
    expect(translate(at(1_800_000), "300", now)).toBe(300);
    expect(translate(at(1_800_000), "3600", now)).toBe(1800);
    for (const raw of ["", "abc", "0", "-1"]) {
      expect(translate(at(1_800_000), raw, now)).toBe(1800);
    }
  });

  it("leaves the runner default in place without a usable gate deadline", () => {
    for (const raw of [undefined, "", "abc", "0", "-5"]) {
      expect(translate(raw, "300", now)).toBeUndefined();
      expect(translate(raw, undefined, now)).toBeUndefined();
    }
    expect(translate(at(-5000), undefined, now)).toBe(-5);
  });
});

describe("run-tests-cached gate deadline", () => {
  function runWithDeadline(
    pkg: string,
    cache: string,
    junit: string,
    env: Record<string, string>,
  ) {
    const result = spawnSync(process.execPath, wrapperArgs("fast"), {
      cwd: pkg,
      encoding: "utf8",
      env: { ...wrapperEnv(cache, junit), ...env },
    });
    return {
      code: result.status ?? -1,
      output: `${result.stdout ?? ""}${result.stderr ?? ""}`,
    };
  }

  function deadlineEnv(offsetMs: number): Record<string, string> {
    return { [GATE_DEADLINE_ENV]: String(Date.now() + offsetMs) };
  }

  function observerPackage(): string {
    const pkg = miniPackage();
    const body = [
      'import { expect, it } from "bun:test";',
      'import { writeFileSync } from "node:fs";',
      'import path from "node:path";',
      'it("records the suite timeout and admits slow work", async () => {',
      '  writeFileSync(path.join(import.meta.dir, "../observed.txt"), process.env.FACTORY_SUITE_TIMEOUT_SEC ?? "unset");',
      "  await new Promise((resolve) => setTimeout(resolve, 1500));",
      "  expect(1).toBe(1);",
      "});",
      "",
    ].join("\n");
    fs.writeFileSync(path.join(pkg, "test", "a.test.ts"), body);
    return pkg;
  }

  function observedTimeout(pkg: string): number {
    const file = path.join(pkg, "observed.txt");
    return Number(fs.readFileSync(file, "utf8").trim());
  }

  it("admits work beyond the default suite timeout inside a larger gate deadline on a forced miss", () => {
    const pkg = observerPackage();
    const cache = makeTmp("turbo-cache-");
    const junit = path.join(makeTmp("junit-"), "junit.xml");
    const run = runWithDeadline(pkg, cache, junit, deadlineEnv(2_400_000));
    expect(run.code).toBe(0);
    expect(run.output).toMatch(MISS);
    expect(observedTimeout(pkg)).toBeGreaterThan(DEFAULT_SUITE_TIMEOUT_SEC);
    expect(observedTimeout(pkg)).toBeLessThanOrEqual(2400);
    const hit = runWithDeadline(pkg, cache, junit, deadlineEnv(2_500_000));
    expect(hit.code).toBe(0);
    expect(hit.output).toMatch(HIT);
  }, 300_000);

  it("honors a tighter suite timeout over the gate deadline through turbo", () => {
    const pkg = observerPackage();
    const cache = makeTmp("turbo-cache-");
    const junit = path.join(makeTmp("junit-"), "junit.xml");
    const run = runWithDeadline(pkg, cache, junit, {
      [GATE_DEADLINE_ENV]: String(Date.now() + 700_000),
      FACTORY_SUITE_TIMEOUT_SEC: "500",
    });
    expect(run.code).toBe(0);
    expect(observedTimeout(pkg)).toBeGreaterThan(400);
    expect(observedTimeout(pkg)).toBeLessThanOrEqual(500);
  }, 300_000);

  it("expires at once on an already-passed gate deadline instead of the runner default", () => {
    const pkg = observerPackage();
    const cache = makeTmp("turbo-cache-");
    const junit = path.join(makeTmp("junit-"), "junit.xml");
    const startedAt = Date.now();
    const run = runWithDeadline(pkg, cache, junit, deadlineEnv(-60_000));
    const elapsedMs = Date.now() - startedAt;
    expect(run.code).not.toBe(0);
    expect(run.output).toContain("suite deadline 0.001s exceeded");
    expect(elapsedMs).toBeLessThan(120_000);
  }, 300_000);
});
