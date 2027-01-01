/** Shared fixtures for the tester's launch tests. */
import fs from "node:fs";
import path from "node:path";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { runGoal } from "../../src/kernel/launch.js";
import { testPriceSource } from "../helpers/price-source.js";
import { DEFAULT_RUN_YAML, type E2EGoal } from "./e2e-helpers.js";
import { scriptKernelRoleFallbacks } from "./fake-defaults.js";
import { whenTurn } from "./s2-helpers.js";
import { outcome as goalOutcome } from "./test-env.js";

const REPO_HEAD = [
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

/** A harness whose ingestion `infra` turn waits on `gate` before it answers. */
export function harnessHoldingTester(gate: () => Promise<void>): FakeHarness {
  const harness = new FakeHarness({ id: "fake" });
  harness.script(
    async (req) => {
      await gate();
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: "infra" }) },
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

export function inbox(goal: E2EGoal): string[] {
  const dir = path.join(goal.goalDir, "mailbox/inbox");
  return fs.existsSync(dir)
    ? fs
        .readdirSync(dir, { withFileTypes: true })
        .filter((entry) => entry.isFile() && !entry.name.startsWith("."))
        .map((entry) => entry.name)
        .sort()
    : [];
}
