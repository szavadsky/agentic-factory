import { expect } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  FakeHarness,
  fakeTurnIdentity,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import {
  runBoundary,
  type BoundaryOptions,
} from "../../src/kernel/boundary.js";
import { makeCause } from "../../src/kernel/cause.js";
import { derive } from "../../src/kernel/derive.js";
import { runPlanCheckPm, runStallPm } from "../../src/kernel/pm.js";
import { PLAN_CHECK_STEP } from "../../src/kernel/plan-check.js";
import {
  PLAN_REVIEW_STEP,
  PLAN_RETURN_STEP,
} from "../../src/kernel/plan-review.js";
import { scriptMeta } from "../../src/kernel/record.js";
import type { KernelRuntime } from "../../src/kernel/types.js";
import { simpleTask } from "./e2e-helpers.js";
import { ALIASES } from "./plan-review-fixtures.js";
import { makeRuntime, setupFlowRepo, whenTurn } from "./s2-helpers.js";
import { promptWithFolder } from "./launch-folder-helpers.js";
import { outcome } from "./test-env.js";

/** The review fixtures plus the boundary roles a second iteration runs. */
const ALIASES_WITH_PACK = {
  ...ALIASES,
  digest: { harness: "fake", model: "fake-digest" },
  "pack-preparer": { harness: "fake", model: "fake-pack-prep" },
};

export interface Fixture {
  repo: ReturnType<typeof setupFlowRepo>["repo"];
  runtime: KernelRuntime;
  harness: FakeHarness;
  planPath: string;
  pmHook?: () => void;
  pmHookWired?: boolean;
}

/** A goal whose first boundary derives `alpha` and stores the bullet baseline. */
export async function derivedGoal(
  planText = "# Plan\n\n- alpha — Create alpha.\n  - order: at once.\n",
  taskText?: string | Record<string, string>,
): Promise<Fixture> {
  const { repo, goal } = setupFlowRepo({ aliases: ALIASES_WITH_PACK });
  const harness = new FakeHarness({ id: "fake" });
  const runtime = await makeRuntime(repo, goal, { fake: harness });
  const planPath = path.join(runtime.store.goalDir, "plan.md");
  const files =
    typeof taskText === "string"
      ? { alpha: taskText }
      : (taskText ?? { alpha: simpleTask("alpha", "alpha.txt") });
  harness.script(
    (req, ctx) => {
      fs.writeFileSync(planPath, planText);
      ctx.writeOutcome(
        outcome({ summary: "planned alpha", decision: "continue" }),
      );
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: "architect" }) },
  );
  harness.script(
    (req, ctx) => {
      for (const [slug, text] of Object.entries(files)) {
        fs.writeFileSync(path.join(runtime.store.tasksDir, `${slug}.md`), text);
      }
      ctx.writeOutcome(outcome({ summary: "filed alpha" }));
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: "pm" }) },
  );
  const first = await runBoundary(runtime, { relaunch: false });
  expect(first.decision).toBe("continue");
  expect(
    fs.existsSync(
      path.join(runtime.store.goalDir, "iterations/1/plan-bullets.json"),
    ),
  ).toBe(true);
  return { repo, runtime, harness, planPath };
}

/** A goal whose plan carries `alpha` under milestone `m1`, derived with that tag. */
export async function derivedMilestoneGoal(): Promise<Fixture> {
  return derivedGoal(
    "# Plan\n\n## m1 — Followthrough.\ndirection: Build alpha first.\n\n- alpha — Create alpha.\n  - order: at once.\n",
    simpleTask("alpha", "alpha.txt").replace(
      "source: plan",
      "milestone: m1\nsource: plan",
    ),
  );
}

/** Rewrites a task file with a bumped revision: the PM re-derived it in place. */
export function bumpRevision(runtime: KernelRuntime, slug: string): void {
  const file = path.join(runtime.store.tasksDir, `${slug}.md`);
  const text = fs.readFileSync(file, "utf8");
  const updated = /^revision:.*$/m.test(text)
    ? text.replace(/^revision:.*$/m, "revision: 1")
    : text.replace("source: plan", "revision: 1\nsource: plan");
  fs.writeFileSync(file, updated);
}

/** Appends a park record for `slug` at `revision`: a re-park after re-derivation. */
export async function reparkAtRevision(
  runtime: KernelRuntime,
  slug: string,
  revision: number,
): Promise<void> {
  await runtime.store.appendRecord(
    scriptMeta(1, "park", { slug, round: 2, revision }),
    { ok: true, cause: makeCause("failed", "runner crashed again") },
  );
}

/** Runs one stall-PM turn that amends `slug` and re-parks it at the new revision. */
export async function amendThroughStall(
  fixture: Fixture,
  slug: string,
): Promise<void> {
  const { runtime, harness } = fixture;
  const state = derive(
    await runtime.store.listTasks(),
    await runtime.store.listRecords(),
    runtime.configs.process.flows,
  );
  harness.script(
    (req, ctx) => {
      bumpRevision(runtime, slug);
      ctx.writeOutcome(
        outcome({
          summary: `amended ${slug}`,
          stallRoutes: [{ slug, action: "amend", reason: "retry in place" }],
        }),
      );
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: "pm" }) },
  );
  const stall = await runStallPm(runtime, {
    iteration: 1,
    state,
    slugs: [slug],
    cwd: runtime.paths.goalCheckout,
  });
  expect(stall.continued).toEqual([slug]);
  await reparkAtRevision(runtime, slug, 1);
}

/** Runs one plan-check PM turn that amends `slug` in place and continues it. */
export async function amendThroughPlanCheck(
  fixture: Fixture,
  slug: string,
): Promise<void> {
  const { runtime, harness } = fixture;
  const state = derive(
    await runtime.store.listTasks(),
    await runtime.store.listRecords(),
    runtime.configs.process.flows,
  );
  const reason = "the brief was too vague to retry";
  harness.script(
    (req, ctx) => {
      bumpRevision(runtime, slug);
      ctx.writeOutcome(
        outcome({
          summary: `amended ${slug}`,
          planCheckRoutes: [{ slug, action: "continue", reason }],
        }),
      );
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: "pm" }) },
  );
  const check = await runPlanCheckPm(runtime, {
    iteration: 1,
    state,
    followUps: [{ kind: "amend", slug, reason }],
    cwd: runtime.paths.goalCheckout,
  });
  expect(check.continued).toEqual([slug]);
  await reparkAtRevision(runtime, slug, 1);
}

/** Runs one more changed-plan boundary and asserts it raised no new return. */
export async function expectNoNewReturn(fixture: Fixture): Promise<void> {
  const reviews = () =>
    fixture.harness.calls.filter(
      (call) => fakeTurnIdentity(call).step === PLAN_REVIEW_STEP,
    ).length;
  const reviewsBefore = reviews();
  const returnCount = returns(fixture).length;
  await secondBoundary(
    fixture,
    (plan) => plan.replace("# Plan", "# Plan (reviewed)"),
    undefined,
    undefined,
    1,
    {
      drainedEpics: [
        {
          epic: "alpha",
          cause: makeCause(
            "blocked",
            "alpha bullet edited upstream while alpha is started",
          ),
        },
      ],
    },
  );
  expect(reviews()).toBeGreaterThan(reviewsBefore);
  expect(returns(fixture)).toHaveLength(returnCount);
}

/** Runs a second boundary whose architect rewrites the plan with `edit`. */
export async function secondBoundary(
  fixture: Fixture,
  edit: (plan: string) => string,
  returnPrompt?: (prompt: string) => void,
  onPm?: () => void,
  marks = 1,
  opts: { drainedEpics?: BoundaryOptions["drainedEpics"] } = {},
  decision: "continue" | "blocked" = "continue",
): Promise<Fixture> {
  const { runtime, harness, planPath } = fixture;
  harness.script(
    (req, ctx) => {
      ctx.writeOutcome(
        outcome({
          summary: "plan holds",
          planCheck: { verdict: "progress", evidence: [], followUps: [] },
        }),
      );
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: PLAN_CHECK_STEP }) },
  );
  harness.script(
    (req, ctx) => {
      fs.writeFileSync(
        planPath,
        edit(fs.readFileSync(planPath, "utf8")),
        "utf8",
      );
      ctx.writeOutcome(
        outcome({ summary: "edited the plan", decision: "continue" }),
      );
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: "architect" }) },
  );
  harness.script(
    (req, ctx) => {
      returnPrompt?.(promptWithFolder(req));
      ctx.writeOutcome(
        outcome({
          summary: "answered the finding",
          planReviewMarks: Array.from({ length: marks }, (_, i) => ({
            finding: i + 1,
            mark: "helpful" as const,
          })),
        }),
      );
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: PLAN_RETURN_STEP }) },
  );
  fixture.pmHook = onPm;
  if (!fixture.pmHookWired) {
    fixture.pmHookWired = true;
    harness.script(
      (req, ctx) => {
        fixture.pmHook?.();
        ctx.writeOutcome(outcome({ summary: "the plan stands" }));
        return fakeTurnResult(req);
      },
      { when: whenTurn({ step: "pm" }), fallback: true },
    );
  }
  const result = await runBoundary(runtime, {
    relaunch: false,
    ...opts,
    drainedEpics: opts.drainedEpics ?? FORCE_CONSULT.drainedEpics,
  });
  expect(result.decision).toBe(decision);
  return fixture;
}

/** Boundary opts that force a plan-review consult for `alpha`. */
export const FORCE_CONSULT: {
  drainedEpics?: BoundaryOptions["drainedEpics"];
} = {
  drainedEpics: [
    {
      epic: "alpha",
      cause: makeCause("blocked", "plan edit held for review"),
    },
  ],
};

/** Runs a second boundary expecting a blocked outcome. */
export async function secondBoundaryBlocked(
  fixture: Fixture,
  edit: (plan: string) => string,
  returnPrompt?: (prompt: string) => void,
  onPm?: () => void,
  marks = 1,
  opts: { drainedEpics?: BoundaryOptions["drainedEpics"] } = {},
): Promise<Fixture> {
  return secondBoundary(
    fixture,
    edit,
    returnPrompt,
    onPm,
    marks,
    opts,
    "blocked",
  );
}

/** Writes a simple task file for `slug` into the tasks directory. */
export function writeSimpleTask(runtime: KernelRuntime, slug: string): void {
  fs.writeFileSync(
    path.join(runtime.store.tasksDir, `${slug}.md`),
    simpleTask(slug, `${slug}.txt`),
  );
}

export function returns(fixture: Fixture): string[] {
  return fixture.harness.calls
    .filter((call) => fakeTurnIdentity(call).step === PLAN_RETURN_STEP)
    .map((call) => call.prompt);
}

/** Marks `alpha` started: a park record is work the bullet can no longer re-derive. */
export async function startAlpha(runtime: KernelRuntime): Promise<void> {
  await runtime.store.appendRecord(
    {
      iteration: 1,
      step: "implement",
      round: 1,
      slug: "alpha",
      revision: 0,
      actor: "agent",
    },
    { ok: true },
  );
  await runtime.store.appendRecord(
    scriptMeta(1, "park", { slug: "alpha", round: 1, revision: 0 }),
    { ok: true, cause: makeCause("failed", "runner crashed") },
  );
  const state = derive(
    await runtime.store.listTasks(),
    await runtime.store.listRecords(),
    runtime.configs.process.flows,
  );
  expect(state.tasks.alpha?.status).toBe("parked");
  expect(state.tasks.alpha?.started).toBe(true);
}
