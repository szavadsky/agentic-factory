/**
 * Shared setup for the separate-hold tester tests: one open tester concern
 * in `separate` mode, its fix/feature tasks, and a second raising turn.
 */
import fs from "node:fs";
import path from "node:path";
import yaml from "yaml";
import { recordedConcernId } from "../../src/core/concerns.js";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { holdsDir } from "../../src/kernel/mailbox.js";
import { scriptMeta } from "../../src/kernel/record.js";
import type { KernelRuntime } from "../../src/kernel/types.js";
import { task } from "./helpers.js";
import { makeRuntime, setupFlowRepo, whenTurn } from "./s2-helpers.js";
import { writeHold, writePlan } from "./steer-holds-helpers.js";
import { outcome } from "./test-env.js";

export const SEPARATE_CONCERN = {
  kind: "risk" as const,
  calibration: "architect" as const,
  text: "the e2e suite fails on token refresh",
};
export const SEPARATE_CONCERN_ID = recordedConcernId(SEPARATE_CONCERN);
export const SEPARATE_CONCERN_B = {
  kind: "risk" as const,
  calibration: "architect" as const,
  text: "the ui suite fails on snapshot drift",
};
export const SEPARATE_CONCERN_B_ID = recordedConcernId(SEPARATE_CONCERN_B);

export function separateHoldPath(
  runtime: KernelRuntime,
  concernId: string,
): string {
  return path.join(holdsDir(runtime.store), `separate-${concernId}.yaml`);
}

export function readSeparateHold(
  runtime: KernelRuntime,
  concernId: string,
): { slugs: string[]; goal: boolean; openedIteration: number } {
  return yaml.parse(
    fs.readFileSync(separateHoldPath(runtime, concernId), "utf8"),
  );
}

export async function separateHoldFixture(maxSeparateIterations?: number) {
  const { repo, goal } = setupFlowRepo({});
  const harness = new FakeHarness({ id: "fake" });
  const runtime = await makeRuntime(repo, goal, { fake: harness });
  runtime.configs.run.slowFastGate = {
    mode: "separate",
    slow: { prompt: "run the e2e suite" },
    ...(maxSeparateIterations ? { maxSeparateIterations } : {}),
  };
  writePlan(runtime);
  // The concern turn judges the open tester concern and forwards it.
  harness.script(
    (req, ctx) => {
      writeHold(runtime, SEPARATE_CONCERN_ID, []);
      ctx.writeOutcome(outcome({ summary: "concern forwarded" }));
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: "pm" }), fallback: true },
  );
  const { store } = runtime;
  await store.appendRecord(scriptMeta(0, "slow-fast-mode"), {
    ok: true,
    slowFastMode: "separate",
  });
  await store.appendRecord(scriptMeta(0, "tester"), {
    ok: false,
    outcome: {
      status: "done",
      summary: "slow tier red",
      concerns: [SEPARATE_CONCERN],
      forward: [],
    },
  });
  return { repo, runtime, harness };
}

export async function resolveSeparateConcern(
  runtime: KernelRuntime,
): Promise<void> {
  await runtime.store.appendRecord(scriptMeta(1, "plancheck"), {
    ok: true,
    outcome: outcome({
      planCheck: {
        verdict: "progress",
        evidence: [],
        followUps: [],
        concerns: [
          { id: SEPARATE_CONCERN_ID, action: "resolve", reason: "fixed" },
        ],
      },
    }),
  });
}

export async function raiseSecondSeparateConcern(
  runtime: KernelRuntime,
  harness: FakeHarness,
): Promise<void> {
  await runtime.store.appendRecord(scriptMeta(0, "tester"), {
    ok: false,
    outcome: {
      status: "done",
      summary: "slow tier red again",
      concerns: [SEPARATE_CONCERN_B],
      forward: [],
    },
  });
  // The PM turn judges both concerns in this dispatch.
  harness.script(
    (req, ctx) => {
      writeHold(runtime, SEPARATE_CONCERN_ID, []);
      writeHold(runtime, SEPARATE_CONCERN_B_ID, []);
      ctx.writeOutcome(outcome({ summary: "both concerns forwarded" }));
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: "pm" }) },
  );
}

export const separateFeatureTask = (slug: string) =>
  task(slug, { body: `Do ${slug}.\nDone when: ${slug} works.` });
