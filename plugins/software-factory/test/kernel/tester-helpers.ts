/** Shared fixtures for the tester's launch tests. */
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { runGoal } from "../../src/kernel/launch.js";
import { createFolderStore } from "../../src/kernel/store.js";
import type { StepRecord } from "../../src/kernel/types.js";
import { testPriceSource } from "../helpers/price-source.js";
import {
  DEFAULT_RUN_YAML,
  outcome as goalOutcome,
  type E2EGoal,
} from "./e2e-helpers.js";
import { scriptKernelRoleFallbacks } from "./fake-defaults.js";
import { whenTurn } from "./s2-helpers.js";

export const REPO_HEAD = [
  "baseBranch: main",
  "artifactRoot: .factory/artifacts",
  "setup: []",
  "requireGates: false",
].join("\n");

export function runYaml(mode: string, slowPrompt?: string): string {
  return (
    DEFAULT_RUN_YAML +
    `slowFastGate:\n  mode: ${mode}\n` +
    (slowPrompt ? `  slow: { prompt: ${slowPrompt} }\n` : "")
  );
}

export function gatesYaml(...gates: string[]): string {
  return `${REPO_HEAD}\ngates:\n${gates.map((g) => `  - ${g}`).join("\n")}\n`;
}

export function recordsOf(goal: E2EGoal): Promise<StepRecord[]> {
  return createFolderStore(
    goal.goalDir,
    undefined,
    {},
    undefined,
    goal.recordsDir,
  ).listRecords();
}

export async function until(
  check: () => boolean | Promise<boolean>,
): Promise<void> {
  const deadline = Date.now() + 30_000;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error("condition never held");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

export function launchWith(goal: E2EGoal, harness: FakeHarness) {
  return runGoal({
    repo: goal.repo.dir,
    goal: "demo",
    iterations: 1,
    harnesses: { fake: harness },
    baseGates: false,
    priceSource: testPriceSource(goal.repo.dir),
  });
}

/** A harness whose iteration turns wait on `gate` before they answer. */
export function harnessHolding(gate: () => Promise<void>): FakeHarness {
  const harness = new FakeHarness({ id: "fake" });
  harness.script(
    async (req) => {
      await gate();
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: "architect" }) },
  );
  harness.script(
    (req, ctx) => {
      ctx.writeOutcome(goalOutcome({ summary: "progress" }));
      return fakeTurnResult(req);
    },
    { fallback: true },
  );
  scriptKernelRoleFallbacks(harness);
  return harness;
}
