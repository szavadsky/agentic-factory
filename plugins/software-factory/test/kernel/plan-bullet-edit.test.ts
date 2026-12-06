import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  FakeHarness,
  fakeTurnIdentity,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { runBoundary } from "../../src/kernel/boundary.js";
import { makeCause } from "../../src/kernel/cause.js";
import { derive } from "../../src/kernel/derive.js";
import { PLAN_CHECK_STEP } from "../../src/kernel/plan-check.js";
import {
  PLAN_RETURN_STEP,
  PLAN_REVIEW_STEP,
} from "../../src/kernel/plan-review.js";
import { scriptMeta } from "../../src/kernel/record.js";
import type { KernelRuntime } from "../../src/kernel/types.js";
import { simpleTask } from "./e2e-helpers.js";
import { ALIASES } from "./plan-review-fixtures.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  setupFlowRepo,
  whenTurn,
} from "./s2-helpers.js";
import { outcome } from "./test-env.js";

const RULE =
  "task file is immutable outside amend; cancel and re-slug, or continue via `base`";

/** The review fixtures plus the boundary roles a second iteration runs. */
const ALIASES_WITH_PACK = {
  ...ALIASES,
  digest: { harness: "fake", model: "fake-digest" },
  "pack-preparer": { harness: "fake", model: "fake-pack-prep" },
};

interface Fixture {
  repo: ReturnType<typeof setupFlowRepo>["repo"];
  runtime: KernelRuntime;
  harness: FakeHarness;
  planPath: string;
}

/** A goal whose first boundary derives `alpha` and stores the bullet baseline. */
async function derivedGoal(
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
async function derivedMilestoneGoal(): Promise<Fixture> {
  return derivedGoal(
    "# Plan\n\n## m1 — Followthrough.\ndirection: Build alpha first.\n\n- alpha — Create alpha.\n  - order: at once.\n",
    simpleTask("alpha", "alpha.txt").replace(
      "source: plan",
      "milestone: m1\nsource: plan",
    ),
  );
}

/** Rewrites a task file with a bumped revision: the PM re-derived it in place. */
function bumpRevision(runtime: KernelRuntime, slug: string): void {
  const file = path.join(runtime.store.tasksDir, `${slug}.md`);
  fs.writeFileSync(
    file,
    fs
      .readFileSync(file, "utf8")
      .replace("source: plan", "revision: 1\nsource: plan"),
  );
}

/** Runs a second boundary whose architect rewrites the plan with `edit`. */
async function secondBoundary(
  fixture: Fixture,
  edit: (plan: string) => string,
  returnPrompt?: (prompt: string) => void,
  onPm?: () => void,
  marks = 1,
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
      returnPrompt?.(req.prompt);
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
  harness.script(
    (req, ctx) => {
      onPm?.();
      ctx.writeOutcome(outcome({ summary: "the plan stands" }));
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: "pm" }) },
  );
  const result = await runBoundary(runtime, { relaunch: false });
  expect(result.decision).toBe("continue");
  return fixture;
}

function returns(fixture: Fixture): string[] {
  return fixture.harness.calls
    .filter((call) => fakeTurnIdentity(call).step === PLAN_RETURN_STEP)
    .map((call) => call.prompt);
}

/** Marks `alpha` started: a park record is work the bullet can no longer re-derive. */
async function startAlpha(runtime: KernelRuntime): Promise<void> {
  await runtime.store.appendRecord(
    scriptMeta(1, "park", { slug: "alpha", round: 1, revision: 0 }),
    { ok: true, cause: makeCause("failed", "runner crashed") },
  );
  const state = derive(
    await runtime.store.listTasks(),
    await runtime.store.listRecords(),
    runtime.configs.process.flows,
  );
  expect(state.tasks.alpha!.status).toBe("parked");
}

describe("a started task's bullet edited in place", () => {
  it("carries the immutability rule on the plan-return finding list", async () => {
    const fixture = await derivedGoal();
    try {
      await startAlpha(fixture.runtime);
      let prompt = "";
      await secondBoundary(
        fixture,
        (plan) => plan.replace("order: at once.", "order: after beta."),
        (text) => {
          prompt = text;
        },
      );
      expect(returns(fixture)).toHaveLength(1);
      expect(prompt).toContain(RULE);
      expect(prompt).toContain('"alpha"');
      expect(prompt).toContain("plan.md");
    } finally {
      cleanupFlowRepo(fixture.repo);
    }
  });

  it("reports a bullet removed from the plan while its task is open", async () => {
    const fixture = await derivedGoal();
    try {
      let prompt = "";
      await secondBoundary(
        fixture,
        (plan) => plan.replace("- alpha — Create alpha.\n", ""),
        (text) => {
          prompt = text;
        },
      );
      expect(returns(fixture)).toHaveLength(1);
      expect(prompt).toContain(RULE);
      expect(prompt).toContain("removed");
    } finally {
      cleanupFlowRepo(fixture.repo);
    }
  });
});

describe("a pending task's edit without a revision bump", () => {
  it("reports a reworded bullet whose file did not bump revision", async () => {
    const fixture = await derivedGoal();
    try {
      let prompt = "";
      await secondBoundary(
        fixture,
        (plan) => plan.replace("order: at once.", "order: after beta."),
        (text) => {
          prompt = text;
        },
      );
      expect(returns(fixture)).toHaveLength(1);
      expect(prompt).toContain('"alpha"');
      expect(prompt).toContain('bump "revision"');
      expect(prompt).toContain("plan.md");
    } finally {
      cleanupFlowRepo(fixture.repo);
    }
  });

  it("reports nothing for the same edit once the file bumps revision", async () => {
    const fixture = await derivedGoal();
    try {
      await bumpRevision(fixture.runtime, "alpha");
      await secondBoundary(fixture, (plan) =>
        plan.replace("order: at once.", "order: after beta."),
      );
      expect(returns(fixture)).toHaveLength(0);
    } finally {
      cleanupFlowRepo(fixture.repo);
    }
  });

  it("reports a changed milestone whose file did not bump revision", async () => {
    const fixture = await derivedMilestoneGoal();
    try {
      let prompt = "";
      await secondBoundary(
        fixture,
        (plan) =>
          plan.replace(
            "direction: Build alpha first.",
            "direction: Build beta first.",
          ),
        (text) => {
          prompt = text;
        },
      );
      expect(returns(fixture)).toHaveLength(1);
      expect(prompt).toContain('"alpha"');
      expect(prompt).toContain('"m1"');
      expect(prompt).toContain('bump "revision"');
    } finally {
      cleanupFlowRepo(fixture.repo);
    }
  });

  it("reports nothing for the milestone edit once the file bumps revision", async () => {
    const fixture = await derivedMilestoneGoal();
    try {
      await bumpRevision(fixture.runtime, "alpha");
      await secondBoundary(fixture, (plan) =>
        plan.replace(
          "direction: Build alpha first.",
          "direction: Build beta first.",
        ),
      );
      expect(returns(fixture)).toHaveLength(0);
    } finally {
      cleanupFlowRepo(fixture.repo);
    }
  });

  it("keeps a milestone edit finding across later derive stores until the task bumps revision", async () => {
    const fixture = await derivedMilestoneGoal();
    try {
      await secondBoundary(fixture, (plan) =>
        plan.replace(
          "direction: Build alpha first.",
          "direction: Build beta first.",
        ),
      );
      expect(returns(fixture)).toHaveLength(1);
      let thirdPrompt = "";
      await secondBoundary(
        fixture,
        (plan) => `${plan}\n## note\nPlan stands.\n`,
        (text) => {
          thirdPrompt = text;
        },
        () => bumpRevision(fixture.runtime, "alpha"),
      );
      expect(returns(fixture)).toHaveLength(2);
      expect(thirdPrompt).toContain('"alpha"');
      expect(thirdPrompt).toContain('"m1"');
      expect(thirdPrompt).toContain('bump "revision"');
      await secondBoundary(fixture, (plan) => `${plan}\nMore notes.\n`);
      expect(returns(fixture)).toHaveLength(2);
    } finally {
      cleanupFlowRepo(fixture.repo);
    }
  });

  it("clears a persisted milestone edit finding when the plan reverts the milestone text", async () => {
    const fixture = await derivedMilestoneGoal();
    try {
      await secondBoundary(fixture, (plan) =>
        plan.replace(
          "direction: Build alpha first.",
          "direction: Build beta first.",
        ),
      );
      expect(returns(fixture)).toHaveLength(1);
      await secondBoundary(fixture, (plan) =>
        plan.replace(
          "direction: Build beta first.",
          "direction: Build alpha first.",
        ),
      );
      expect(returns(fixture)).toHaveLength(1);
    } finally {
      cleanupFlowRepo(fixture.repo);
    }
  });

  it("isolates persisted milestone findings per task when another task bumps revision", async () => {
    const withMilestone = (slug: string) =>
      simpleTask(slug, `${slug}.txt`).replace(
        "source: plan",
        "milestone: m1\nsource: plan",
      );
    const fixture = await derivedGoal(
      "# Plan\n\n## m1 — Followthrough.\ndirection: Build alpha first.\n\n- alpha — Create alpha.\n  - order: at once.\n- gamma — Create gamma.\n  - order: at once.\n",
      { alpha: withMilestone("alpha"), gamma: withMilestone("gamma") },
    );
    try {
      await secondBoundary(
        fixture,
        (plan) =>
          plan.replace(
            "direction: Build alpha first.",
            "direction: Build beta first.",
          ),
        undefined,
        () => bumpRevision(fixture.runtime, "gamma"),
        2,
      );
      expect(returns(fixture)).toHaveLength(1);
      let thirdPrompt = "";
      await secondBoundary(
        fixture,
        (plan) => `${plan}\n## note\nPlan stands.\n`,
        (text) => {
          thirdPrompt = text;
        },
      );
      expect(returns(fixture)).toHaveLength(2);
      expect(thirdPrompt).toContain('"alpha"');
      expect(thirdPrompt).not.toContain('"gamma"');
    } finally {
      cleanupFlowRepo(fixture.repo);
    }
  });

  it("reports nothing for an untouched milestone", async () => {
    const fixture = await derivedMilestoneGoal();
    try {
      await secondBoundary(
        fixture,
        (plan) => `${plan}\n## note\nPlan stands.\n`,
      );
      expect(returns(fixture)).toHaveLength(0);
    } finally {
      cleanupFlowRepo(fixture.repo);
    }
  });
  it("reports nothing for an edit confined to a fenced code sample", async () => {
    const fixture = await derivedGoal(
      "# Plan\n\n## m1 — Followthrough.\ndirection: Build alpha first.\n\n```md\ndirection: sample v1\n## m2 — sample heading\n```\n\n- alpha — Create alpha.\n  - order: at once.\n",
      simpleTask("alpha", "alpha.txt").replace(
        "source: plan",
        "milestone: m1\nsource: plan",
      ),
    );
    try {
      await secondBoundary(fixture, (plan) =>
        plan.replace("direction: sample v1", "direction: sample v2"),
      );
      expect(returns(fixture)).toHaveLength(0);
    } finally {
      cleanupFlowRepo(fixture.repo);
    }
  });
});

/** Runs the second boundary and asserts it raised no plan-return finding. */
async function expectNoReturn(
  edit: (plan: string) => string,
  before?: (runtime: KernelRuntime) => Promise<unknown>,
): Promise<void> {
  const fixture = await derivedGoal();
  try {
    await before?.(fixture.runtime);
    await secondBoundary(fixture, edit);
    // The review ran on the changed plan; the bullet check is what stayed quiet.
    expect(
      fixture.harness.calls.some(
        (call) => fakeTurnIdentity(call).step === PLAN_REVIEW_STEP,
      ),
    ).toBe(true);
    expect(returns(fixture)).toHaveLength(0);
  } finally {
    cleanupFlowRepo(fixture.repo);
  }
}

describe("bullets the plan return does not report", () => {
  it("reports nothing for an unchanged bullet", async () => {
    await expectNoReturn((plan) => `${plan}\n## note\nPlan stands.\n`);
  });

  it("reports nothing for a new bullet", async () => {
    await expectNoReturn((plan) => `${plan}\n- beta — Create beta.\n`);
  });
});

describe("bullets that are history or a sanctioned leave", () => {
  it("reports nothing for a merged bullet that collapses to its history line", async () => {
    await expectNoReturn(
      (plan) =>
        plan.replace(
          "- alpha — Create alpha.\n  - order: at once.\n",
          "- alpha — merged.\n",
        ),
      (runtime) =>
        runtime.store.appendRecord(scriptMeta(1, "merge", { slug: "alpha" }), {
          ok: true,
          commit: "abc123",
        }),
    );
  });

  it("reports nothing for a cancelled bullet", async () => {
    await expectNoReturn(
      (plan) =>
        `${plan.replace("Create alpha.", "Create alpha later.")}cancelled: alpha — spent\n`,
      (runtime) =>
        runtime.store.appendRecord(scriptMeta(1, "cancel", { slug: "alpha" }), {
          ok: true,
          cause: makeCause("note", "spent"),
        }),
    );
  });

  it("reports nothing once the plan cancels the slug for a re-slug", async () => {
    await expectNoReturn(
      (plan) =>
        `${plan.replace("Create alpha.", "Create alpha later.")}cancelled: alpha — replaced by alpha-v2\n- alpha-v2 — Continue the work.\n`,
    );
  });
});
