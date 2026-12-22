/** Fixtures shared by the codereview skip-rule tests. */

import fs from "node:fs";
import path from "node:path";
import {
  FakeHarness,
  fakeTurnIdentity,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { scriptMeta } from "../../src/kernel/record.js";
import {
  ARCHITECT_REASONS,
  type KernelRuntime,
  type Outcome,
} from "../../src/kernel/types.js";
import { createTmpRepo, type TmpRepo } from "../helpers/tmp-repo.js";
import type { Fixture } from "./boundary-gate-helpers.js";
import { reviewed } from "./plan-review-fixtures.js";
import { whenTurn } from "./s2-helpers.js";
import { outcome } from "./test-env.js";

export const EMPTY_FINDINGS: NonNullable<Outcome["planReview"]> = {
  technical: [],
  planNotes: [],
};

/** The shipped codereview position, without a plan review turn in between. */
export function configureCodereviewFlow(runtime: KernelRuntime): void {
  runtime.configs.process.architecture = {
    ...runtime.configs.process.architecture,
    flows: [
      {
        when: [...ARCHITECT_REASONS],
        steps: [
          { id: "architect" },
          {
            id: "codereview",
            prompt: "codereview",
            alias: "architect",
            session: "architect",
            deliverable: "code review findings",
          },
          { id: "pm" },
        ],
      },
    ],
  };
}

export function scriptFlow(fx: Fixture, opts: { steer?: string } = {}): void {
  const planPath = path.join(fx.runtime.store.goalDir, "plan.md");
  fx.harness.script(
    (req, ctx) => {
      fs.appendFileSync(planPath, "\n## consult\n", "utf8");
      ctx.writeOutcome(
        outcome({
          summary: "planned",
          decision: "continue",
          ...(opts.steer ? { forward: [`steer ${opts.steer}: noted`] } : {}),
        }),
      );
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: "architect" }) },
  );
  fx.harness.script(
    (req, ctx) => {
      ctx.writeOutcome(reviewed("reviewed the merged code", EMPTY_FINDINGS));
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: "codereview" }) },
  );
  fx.harness.script(
    (req, ctx) => {
      ctx.writeOutcome(outcome({ summary: "no tasks to file" }));
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: "pm" }) },
  );
}

export function headOf(fx: Fixture): string {
  return fx.repo.git(["rev-parse", "HEAD"]).stdout;
}

export async function seedBaseline(fx: Fixture, base: string): Promise<void> {
  await fx.runtime.store.appendRecord(
    { ...scriptMeta(0, "baseline"), base },
    { ok: true, checks: [] },
  );
}

export async function seedCodereview(
  fx: Fixture,
  status: "done" | "failed",
): Promise<void> {
  const turn = await fx.runtime.store.startRecord({
    iteration: 1,
    step: "codereview",
    round: 1,
    actor: "agent",
    architect: "main",
    alias: "architect",
    prompt: "codereview",
    model: { id: "fake" },
  });
  await turn.finish({
    stop: { kind: "done" },
    outcome: outcome({
      status,
      summary: status === "done" ? "reviewed the merged code" : "review failed",
      planReview: EMPTY_FINDINGS,
    }),
  });
}

export async function seedLanding(fx: Fixture, commit: string): Promise<void> {
  await fx.runtime.store.appendRecord(
    scriptMeta(1, "merge", { slug: "alpha", architect: "main" }),
    { ok: true, commit },
  );
}

export function stepCalls(harness: FakeHarness, step: string): number {
  return harness.calls.filter((call) => fakeTurnIdentity(call).step === step)
    .length;
}

export function codereviewCalls(harness: FakeHarness): number {
  return stepCalls(harness, "codereview");
}

export async function skipRecords(fx: Fixture) {
  return (await fx.runtime.store.listRecords()).filter(
    (record) => record.step === "codereview-skip",
  );
}

/** The shipped flow shape: codereview ahead of the builtin plan review. */
export function configureShippedShapeFlow(runtime: KernelRuntime): void {
  runtime.configs.process.architecture = {
    ...runtime.configs.process.architecture,
    flows: [
      {
        when: [...ARCHITECT_REASONS],
        steps: [
          { id: "architect" },
          {
            id: "codereview",
            prompt: "codereview",
            alias: "architect",
            session: "architect",
            deliverable: "code review findings",
          },
          { id: "planreview" },
          { id: "pm" },
        ],
      },
    ],
  };
}

/**
 * Two valid flows sharing the `shared` step id: the initial flow runs another
 * prompt under that id, the relaunch flow runs the real codereview.
 */
export function configureSharedStepIdFlows(runtime: KernelRuntime): void {
  runtime.configs.process.architecture = {
    ...runtime.configs.process.architecture,
    flows: [
      {
        when: ["initial"],
        steps: [
          { id: "architect" },
          {
            id: "shared",
            prompt: "pack-preparer",
            alias: "pack-preparer",
            deliverable: "shared step evidence",
          },
          { id: "pm" },
        ],
      },
      {
        when: ["relaunch"],
        steps: [
          { id: "architect" },
          {
            id: "shared",
            prompt: "codereview",
            alias: "architect",
            session: "architect",
            deliverable: "code review findings",
          },
          { id: "pm" },
        ],
      },
    ],
  };
}

/** Runs one scripted consult; `review` selects the shared step's outcome. */
export function scriptConsult(
  fx: Fixture,
  review?: "codereview" | "other",
): void {
  const planPath = path.join(fx.runtime.store.goalDir, "plan.md");
  fx.harness.script(
    (req, ctx) => {
      fs.appendFileSync(planPath, "\n## consult\n", "utf8");
      ctx.writeOutcome(outcome({ summary: "planned", decision: "continue" }));
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: "architect" }) },
  );
  if (review === "codereview") {
    fx.harness.script(
      (req, ctx) => {
        ctx.writeOutcome(reviewed("reviewed the merged code", EMPTY_FINDINGS));
        return fakeTurnResult(req);
      },
      { when: whenTurn({ step: "shared" }) },
    );
  } else if (review === "other") {
    fx.harness.script(
      (req, ctx) => {
        ctx.writeOutcome(outcome({ summary: "another prompt's work" }));
        return fakeTurnResult(req);
      },
      { when: whenTurn({ step: "shared" }) },
    );
  }
  fx.harness.script(
    (req, ctx) => {
      ctx.writeOutcome(outcome({ summary: "no tasks to file" }));
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: "pm" }) },
  );
}

/** Creates a sibling repo and registers it as the runtime's second repo. */
export function addSiblingRepo(fx: Fixture): TmpRepo {
  const sibling = createTmpRepo();
  fx.runtime.repoPaths = [
    fx.runtime.paths,
    {
      ...fx.runtime.paths,
      repoRoot: sibling.dir,
      worktreeRoot: sibling.dir,
      goalCheckout: sibling.dir,
    },
  ];
  return sibling;
}
