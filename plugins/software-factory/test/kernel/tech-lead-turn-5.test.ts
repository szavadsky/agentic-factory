import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { nextPlanCheckRound } from "../../src/kernel/boundary-tech-lead.js";
import { derive } from "../../src/kernel/derive.js";
import {
  consultGate,
  latestPlanCheck,
  TECH_LEAD_STEP,
  planCheckBrief,
  planChecksSinceConsult,
  planSlugs,
  runPlanCheck,
  validatePlanCheck,
} from "../../src/kernel/tech-lead.js";
import { runPlanCheckPm } from "../../src/kernel/pm.js";
import { PLAN_CHECK_ROUTES_STEP } from "../../src/kernel/steps.js";
import { cause, rec, script, task } from "./helpers.js";
import { writeFileTurn } from "./tech-lead-helpers.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  scriptConfirmStopping,
  scriptStallLeave,
  setupFlowRepo,
  whenTurn,
  writeTask,
} from "./s2-helpers.js";
import { runDispatchScenario } from "./scenario-helpers.js";
import { blocked, outcome } from "./test-env.js";
import { promptWithFolder } from "./launch-folder-helpers.js";

const ALIASES = {
  architect: { harness: "fake", model: "fake-architect" },
  pm: { harness: "fake", model: "fake-pm" },
  implementer: { harness: "fake", model: "fake-impl" },
  reviewer: { harness: "fake", model: "fake-review" },
  steward: { harness: "fake", model: "fake-steward" },
  "tech-lead": { harness: "fake", model: "fake-check" },
  intent: { harness: "fake", model: "fake-intent" },
  "plan-reviewer": { harness: "fake", model: "fake-plan-review" },
  "pack-preparer": { harness: "fake", model: "fake-pack-prep" },
};
function registerTechLeadPart11(): void {
  it("skips the tech lead when the goal has no plan", async () => {
    await runDispatchScenario({
      repo: { aliases: ALIASES },
      tasks: [
        task("alpha", { scope: ["alpha.txt"] }),
        task("beta", { scope: ["beta.txt"] }),
      ],
      script: (harness, ctx) => {
        harness.script(writeFileTurn("alpha.txt", "alpha implemented"));
        harness.script((req, ctx) => {
          ctx.writeOutcome(
            outcome({
              ending: { ending: "integrate" },
              summary: "alpha approved",
              verdict: "approve",
              changeSummary: "add alpha.txt",
            }),
          );
          return fakeTurnResult(req);
        });
        harness.script((req, ctx) => {
          ctx.writeOutcome(outcome(blocked("runner crashed mid-turn")));
          return fakeTurnResult(req);
        });
        scriptConfirmStopping(harness, "beta");
        scriptStallLeave(harness, ["beta"], undefined, () => ctx.runtime);
      },
      assert: ({ dispatch: result, records }) => {
        // No plan on disk and no tech lead script: the front path dispatches
        // through exhaustion without spending a tech lead turn.
        expect(result.reason).toBe("boundary");
        const checks = records.filter((r) => r.step === "techlead");
        expect(checks).toHaveLength(0);
      },
    });
  });
}

function registerTechLeadPart12(): void {
  it("defaults planCheckRounds to 2 and honours the knob", async () => {
    const plain = setupFlowRepo({ aliases: ALIASES });
    try {
      const runtime = await makeRuntime(plain.repo, plain.goal, {
        fake: new FakeHarness({ id: "fake" }),
      });
      expect(runtime.limits.planCheckRounds).toBe(2);
    } finally {
      cleanupFlowRepo(plain.repo);
    }
    const tuned = setupFlowRepo({
      aliases: ALIASES,
      limits: { planCheckRounds: 5 },
    });
    try {
      const runtime = await makeRuntime(tuned.repo, tuned.goal, {
        fake: new FakeHarness({ id: "fake" }),
      });
      expect(runtime.limits.planCheckRounds).toBe(5);
    } finally {
      cleanupFlowRepo(tuned.repo);
    }
  });

  it("briefs the tech lead with parked causes", () => {
    const tasks = [task("a"), task("b")];
    const state = derive(tasks, [
      rec(1, {
        slug: "a",
        step: "park",
        ok: true,
        cause: cause("blocked: stuck"),
      }),
    ]);
    const brief = planCheckBrief(state, tasks);
    expect(brief).toContain("- a | parked |");
    expect(brief).toContain("- a: blocked: stuck");
  });

  it("briefs a dependent as ready when a merged continuation stands in for its parked dep", () => {
    const tasks = [
      task("a"),
      task("b", { base: "a" }),
      task("c", { deps: ["a"] }),
    ];
    const state = derive(tasks, [
      rec(1, {
        slug: "a",
        step: "park",
        ok: true,
        cause: cause("empty-diff: no changes"),
      }),
      script(2, { slug: "b", step: "merge", ok: true, commit: "deadbeef" }),
    ]);
    expect(planCheckBrief(state, tasks)).toContain("- c | ready |");
  });
}

function registerTechLeadPart13(): void {
  it("packs the latest reported check", () => {
    const stale = rec(1, {
      slug: undefined,
      step: "techlead",
      outcome: outcome({
        planCheck: {
          verdict: "progress",
          evidence: [{ item: "a", status: "missing", evidence: "old" }],
          followUps: [],
        },
      }),
    });
    const fresh = rec(2, {
      slug: undefined,
      step: "techlead",
      outcome: outcome({
        planCheck: {
          verdict: "architect",
          evidence: [{ item: "a", status: "done", evidence: "new" }],
          followUps: [],
        },
      }),
    });
    const silent = rec(3, { slug: undefined, step: "techlead" });
    expect(latestPlanCheck([stale, silent, fresh])?.verdict).toBe("architect");
    expect(latestPlanCheck([stale, silent, fresh])?.evidence).toEqual([
      { item: "a", status: "done", evidence: "new" },
    ]);
    expect(latestPlanCheck([silent])).toBeUndefined();
    expect(latestPlanCheck([])).toBeUndefined();
    const failed = rec(4, {
      slug: undefined,
      step: "techlead",
      outcome: outcome({
        status: "failed",
        summary: "no outcome after repair",
      }),
    });
    expect(latestPlanCheck([fresh, failed])).toMatchObject({
      verdict: "not run",
      reason: "no outcome after repair",
    });
  });

  it("scopes the latest reported check to the goal or one epic", () => {
    const goal = rec(1, {
      slug: undefined,
      step: "techlead",
      outcome: outcome({
        planCheck: {
          verdict: "progress",
          evidence: [{ item: "plan", status: "done", evidence: "goal holds" }],
          followUps: [],
        },
      }),
    });
    const alpha = rec(2, {
      slug: undefined,
      step: "techlead",
      architect: "alpha",
      outcome: outcome({
        planCheck: {
          verdict: "architect",
          evidence: [
            { item: "alpha.build", status: "missing", evidence: "no task" },
          ],
          followUps: [],
        },
      }),
    });
    const beta = rec(3, {
      slug: undefined,
      step: "techlead",
      architect: "beta",
      outcome: outcome({
        planCheck: {
          verdict: "progress",
          evidence: [{ item: "beta.build", status: "done", evidence: "held" }],
          followUps: [],
        },
      }),
    });

    expect(latestPlanCheck([goal, alpha, beta])?.evidence).toEqual([
      { item: "plan", status: "done", evidence: "goal holds" },
    ]);
    expect(latestPlanCheck([goal, alpha, beta], "alpha")?.verdict).toBe(
      "architect",
    );
    expect(latestPlanCheck([goal, alpha, beta], "beta")?.verdict).toBe(
      "progress",
    );
    expect(latestPlanCheck([goal, alpha, beta], "gamma")).toBeUndefined();
  });
}

function registerTechLeadPart14(): void {
  it("bounds follow-up slugs by plan bullets and exempts a dead dep", () => {
    const plan = [
      "# Plan",
      "",
      "- app — App works.",
      "- beta — Beta works.",
      "",
      "Retired: gamma was merged.",
    ].join("\n");
    expect([...planSlugs(plan)].sort()).toEqual(["app", "beta"]);
    const check = outcome({
      planCheck: {
        verdict: "progress",
        evidence: [],
        followUps: [
          {
            kind: "missing-dep",
            slug: "app",
            dep: "ghost",
            reason: "ghost is gone",
          },
          { kind: "amend", slug: "gamma", reason: "retry the old slug" },
        ],
      },
    });
    expect(validatePlanCheck([plan], check)).toEqual([
      'follow-up slug "gamma" has no "- gamma —" bullet in the plan; merged and retired slugs are history',
    ]);
  });
}

function registerTechLeadPart15(): void {
  it("accepts a follow-up named by any active plan and rejects one named by none", () => {
    const goal =
      "# Goal\n\n## Architect register\n\n- epic `auth` | architect `subarchitect` | plan `epics/auth.md` | scope `src/auth/**` | opened i1 | active\n";
    const auth = "# Epic auth\n\n- auth.login — Add login.\n";
    const check = outcome({
      planCheck: {
        verdict: "progress",
        evidence: [],
        followUps: [
          { kind: "amend", slug: "auth.login", reason: "retry the turn" },
          { kind: "replace", slug: "retired", reason: "not in any plan" },
        ],
      },
    });
    expect(validatePlanCheck([goal, auth], check)).toEqual([
      'follow-up slug "retired" has no "- retired —" bullet in the plan; merged and retired slugs are history',
    ]);
  });
}

/** The tech lead's first answer: one valid cancel and one slug missing from the plan. */
function scriptOutsideFollowUpCheck(harness: FakeHarness): void {
  harness.script(
    (req, ctx) => {
      ctx.writeOutcome(
        outcome({
          summary: "beta can continue",
          planCheck: {
            verdict: "progress",
            evidence: [],
            followUps: [
              { kind: "cancel", slug: "beta", reason: "no longer worth it" },
              { kind: "amend", slug: "retired", reason: "old slug" },
            ],
          },
        }),
      );
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: TECH_LEAD_STEP }) },
  );
}

/** The repair answer after the outside follow-up is dropped from the brief. */
function scriptOutsideFollowUpRepair(
  harness: FakeHarness,
  onPrompt: (prompt: string) => void,
): void {
  harness.script(
    (req, ctx) => {
      onPrompt(promptWithFolder(req));
      ctx.writeOutcome(
        outcome({
          summary: "beta can continue",
          planCheck: {
            verdict: "progress",
            evidence: [],
            followUps: [
              { kind: "cancel", slug: "beta", reason: "no longer worth it" },
            ],
          },
        }),
      );
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: TECH_LEAD_STEP }) },
  );
}

/** The PM turn that leaves the surviving follow-up to the architect. */
function scriptLeaveFollowUpPm(
  harness: FakeHarness,
  onPrompt: (prompt: string) => void,
): void {
  harness.script(
    (req, ctx) => {
      onPrompt(promptWithFolder(req));
      ctx.writeOutcome(
        outcome({
          summary: "left beta",
          planCheckRoutes: [
            { slug: "beta", action: "leave", reason: "needs the architect" },
          ],
        }),
      );
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: "pm" }) },
  );
}

function registerTechLeadPart16(): void {
  it("repairs a follow-up outside the plan and briefs the PM with the rest", async () => {
    const { repo, goal } = setupFlowRepo({ aliases: ALIASES });
    try {
      const harness = new FakeHarness({ id: "fake" });
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      await writeTask(runtime, task("beta", { scope: ["beta.txt"] }));
      fs.writeFileSync(
        path.join(runtime.store.goalDir, "plan.md"),
        "# Plan\n\n- beta — Beta.\n",
        "utf8",
      );
      const state = derive(
        await runtime.store.listTasks(),
        await runtime.store.listRecords(),
        runtime.configs.process.flows,
      );

      scriptOutsideFollowUpCheck(harness);
      let repairPrompt = "";
      scriptOutsideFollowUpRepair(harness, (prompt) => {
        repairPrompt = prompt;
      });

      const checked = await runPlanCheck(runtime, {
        iteration: 1,
        round: 1,
        state,
      });
      expect(checked.verdict).toBe("progress");
      expect(checked.followUps.map((item) => item.slug)).toEqual(["beta"]);
      expect(repairPrompt).toContain(
        'follow-up slug "retired" has no "- retired —" bullet in the plan',
      );
      expect(repairPrompt).not.toContain('follow-up slug "beta"');

      let pmPrompt = "";
      scriptLeaveFollowUpPm(harness, (prompt) => {
        pmPrompt = prompt;
      });
      const followed = await runPlanCheckPm(runtime, {
        iteration: 1,
        state,
        followUps: checked.followUps,
        cwd: runtime.paths.goalCheckout,
      });
      expect(followed.left).toEqual(["beta"]);
      expect(pmPrompt).toContain("- beta (cancel)");
      expect(pmPrompt).not.toContain("- retired (");
    } finally {
      cleanupFlowRepo(repo);
    }
  });
}

function registerTechLeadPart17(): void {
  it("does not spend plan-check rounds or pack status on recovery-sealed crashes", () => {
    const orphan = {
      reason: "unended",
      closedBy: "recovery" as const,
      checkedAt: "x",
    };
    const crash = (seq: number) =>
      rec(seq, {
        slug: undefined,
        step: TECH_LEAD_STEP,
        ok: false,
        stop: { kind: "infra", cause: "crash" },
        orphan,
      });
    const spent = (seq: number) => [
      rec(seq, {
        slug: undefined,
        step: TECH_LEAD_STEP,
        planCheckOrigin: "wave-end",
        outcome: outcome({
          planCheck: {
            verdict: "progress",
            evidence: [],
            followUps: [{ kind: "amend", slug: "a", reason: "stale" }],
          },
        }),
      }),
      script(seq + 1, {
        slug: undefined,
        step: PLAN_CHECK_ROUTES_STEP,
        ok: true,
        outcome: outcome({
          planCheckRoutes: [{ slug: "a", action: "continue", reason: "x" }],
        }),
      }),
    ];
    const crashes = [crash(1), crash(2)];
    expect(planChecksSinceConsult(crashes)).toHaveLength(0);
    expect(nextPlanCheckRound(crashes)).toBe(1);
    expect(consultGate({ plan: true, records: crashes, bound: 2 })).toBe(
      "check",
    );
    const noOutcome = rec(3, { slug: undefined, step: TECH_LEAD_STEP });
    expect(planChecksSinceConsult([...crashes, noOutcome])).toHaveLength(0);
    const genuine = [...crashes, ...spent(3)];
    expect(planChecksSinceConsult(genuine)).toHaveLength(1);
    expect(nextPlanCheckRound(genuine)).toBe(2);
    expect(consultGate({ plan: true, records: genuine, bound: 1 })).toBe(
      "consult",
    );

    const [progress] = spent(6);
    expect(latestPlanCheck([progress!, crash(8)])?.verdict).toBe("progress");

    const consulted = rec(10, {
      slug: undefined,
      step: "architect",
      outcome: outcome({ decision: "continue" }),
    });
    const sealedArchitect = rec(13, {
      slug: undefined,
      step: "architect",
      ok: false,
      stop: { kind: "infra", cause: "crash" },
      orphan,
    });
    expect(
      planChecksSinceConsult([consulted, ...spent(11), sealedArchitect]),
    ).toHaveLength(1);
  });
}

describe("tech lead", () => {
  registerTechLeadPart11();
  registerTechLeadPart12();
  registerTechLeadPart13();
  registerTechLeadPart14();
  registerTechLeadPart15();
  registerTechLeadPart16();
  registerTechLeadPart17();
});
