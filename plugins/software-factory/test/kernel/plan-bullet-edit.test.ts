import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { fakeTurnIdentity } from "../../src/harness/fake/index.js";
import { makeCause } from "../../src/kernel/cause.js";
import { derive } from "../../src/kernel/derive.js";
import { PLAN_REVIEW_STEP } from "../../src/kernel/plan-review.js";
import { scriptMeta } from "../../src/kernel/record.js";
import type { KernelRuntime } from "../../src/kernel/types.js";
import { simpleTask } from "./e2e-helpers.js";
import {
  amendThroughPlanCheck,
  amendThroughStall,
  bumpRevision,
  derivedGoal,
  derivedMilestoneGoal,
  expectNoNewReturn,
  reparkAtRevision,
  returns,
  secondBoundary,
  secondBoundaryBlocked,
  startAlpha,
  writeSimpleTask,
} from "./plan-bullet-edit-helpers.js";
import { cleanupFlowRepo } from "./s2-helpers.js";

const STARTED_RULE =
  'amend its task file in place and bump "revision": the branch is kept';
const REMOVED_RULE = "restore the bullet, or retire the task with a";

describe("a started task's bullet edited in place", () => {
  it("asks for an in-place amend, never a cancel and re-slug", async () => {
    const fixture = await derivedGoal();
    try {
      await startAlpha(fixture.runtime);
      let prompt = "";
      await secondBoundaryBlocked(
        fixture,
        (plan) => plan.replace("order: at once.", "order: after beta."),
        (text) => {
          prompt = text;
        },
      );
      expect(returns(fixture)).toHaveLength(1);
      expect(prompt).toContain(STARTED_RULE);
      expect(prompt).not.toContain("re-slug");
      expect(prompt).toContain('"alpha"');
      expect(prompt).toContain("plan.md");
    } finally {
      cleanupFlowRepo(fixture.repo);
    }
  });

  it("reports nothing once the started task's file bumps revision, and keeps it started", async () => {
    const fixture = await derivedGoal();
    try {
      await startAlpha(fixture.runtime);
      bumpRevision(fixture.runtime, "alpha");
      await reparkAtRevision(fixture.runtime, "alpha", 1);
      await secondBoundary(fixture, (plan) =>
        plan.replace("order: at once.", "order: after beta."),
      );
      expect(returns(fixture)).toHaveLength(0);
      const state = derive(
        await fixture.runtime.store.listTasks(),
        await fixture.runtime.store.listRecords(),
        fixture.runtime.configs.process.flows,
      );
      expect(state.tasks.alpha?.started).toBe(true);
      expect(state.tasks.alpha?.status).toBe("parked");
    } finally {
      cleanupFlowRepo(fixture.repo);
    }
  });

  it("still reports a bullet edit after a stall amend re-parks the task at the new revision", async () => {
    const fixture = await derivedGoal();
    try {
      await startAlpha(fixture.runtime);
      await amendThroughStall(fixture, "alpha");
      let prompt = "";
      await secondBoundaryBlocked(
        fixture,
        (plan) => plan.replace("order: at once.", "order: after beta."),
        (text) => {
          prompt = text;
        },
      );
      expect(returns(fixture)).toHaveLength(1);
      expect(prompt).toContain('"alpha"');
    } finally {
      cleanupFlowRepo(fixture.repo);
    }
  });

  it("still reports a bullet edit after a plan-check amend re-parks the task at the new revision", async () => {
    const fixture = await derivedGoal();
    try {
      await startAlpha(fixture.runtime);
      await amendThroughPlanCheck(fixture, "alpha");
      let prompt = "";
      await secondBoundaryBlocked(
        fixture,
        (plan) => plan.replace("order: at once.", "order: after beta."),
        (text) => {
          prompt = text;
        },
      );
      expect(returns(fixture)).toHaveLength(1);
      expect(prompt).toContain('"alpha"');
      expect(prompt).toContain(STARTED_RULE);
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
      expect(prompt).toContain(REMOVED_RULE);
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
      await secondBoundaryBlocked(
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
      await secondBoundaryBlocked(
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
      await secondBoundaryBlocked(fixture, (plan) =>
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
      await secondBoundaryBlocked(fixture, (plan) =>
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
      await secondBoundaryBlocked(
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
      await secondBoundaryBlocked(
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
  onPm?: (runtime: KernelRuntime) => void,
): Promise<void> {
  const fixture = await derivedGoal();
  try {
    await before?.(fixture.runtime);
    await secondBoundary(
      fixture,
      edit,
      undefined,
      onPm && (() => onPm(fixture.runtime)),
    );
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
    await expectNoReturn(
      (plan) => `${plan}\n- beta — Create beta.\n`,
      undefined,
      (runtime) => writeSimpleTask(runtime, "beta"),
    );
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

  it("reports nothing for a cancelled bullet collapsed to its leave line", async () => {
    await expectNoReturn(
      (plan) =>
        `${plan.replace("- alpha — Create alpha.\n  - order: at once.\n", "- alpha — cancelled.\n")}cancelled: alpha — spent\n`,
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
      undefined,
      (runtime) => writeSimpleTask(runtime, "alpha-v2"),
    );
  });
});

describe("an upstream bullet edit alongside a downstream deps change", () => {
  it("continues both tasks: no cancel, no re-slug, revision bumped only on the brief change", async () => {
    const fixture = await derivedGoal(
      "# Plan\n\n- alpha — Create alpha.\n  - order: at once.\n- beta — Create beta.\n  - order: at once.\n- gamma — Create gamma.\n  - order: at once.\n",
      {
        alpha: simpleTask("alpha", "alpha.txt"),
        beta: simpleTask("beta", "beta.txt", { deps: ["alpha"] }),
        gamma: simpleTask("gamma", "gamma.txt"),
      },
    );
    try {
      await startAlpha(fixture.runtime);
      let prompt = "";
      await secondBoundary(
        fixture,
        (plan) =>
          plan.replace(
            "alpha.\n  - order: at once.",
            "alpha.\n  - order: after gamma.",
          ),
        (text) => {
          prompt = text;
        },
        () => {
          bumpRevision(fixture.runtime, "alpha");
          const beta = path.join(fixture.runtime.store.tasksDir, "beta.md");
          fs.writeFileSync(
            beta,
            fs
              .readFileSync(beta, "utf8")
              .replace("deps: [alpha]", "deps: [gamma]"),
          );
        },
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
      expect(returns(fixture)).toHaveLength(1);
      expect(prompt).toContain('"alpha"');
      expect(prompt).not.toContain('"beta"');
      const tasks = await fixture.runtime.store.listTasks();
      const state = derive(
        tasks,
        await fixture.runtime.store.listRecords(),
        fixture.runtime.configs.process.flows,
      );
      expect(tasks.map((task) => task.slug).sort()).toEqual([
        "alpha",
        "beta",
        "gamma",
      ]);
      const bySlug = new Map(tasks.map((task) => [task.slug, task]));
      expect(bySlug.get("alpha")?.revision).toBe(1);
      expect(bySlug.get("beta")?.revision).toBe(0);
      expect(bySlug.get("beta")?.deps).toEqual(["gamma"]);
      // The bump re-derives the parked task to pending: it continues, uncancelled.
      expect(state.tasks.alpha?.status).toBe("ready");
      expect(state.tasks.alpha?.park).toBeUndefined();
      expect(state.tasks.alpha?.started).toBe(true);
      // The amend settles the edit: the next changed plan raises no return.
      await expectNoNewReturn(fixture);
      const later = derive(
        await fixture.runtime.store.listTasks(),
        await fixture.runtime.store.listRecords(),
        fixture.runtime.configs.process.flows,
      );
      expect(later.tasks.alpha?.started).toBe(true);
      expect(later.tasks.alpha?.status).not.toBe("cancelled");
      for (const slug of ["beta", "gamma"]) {
        expect(state.tasks[slug]?.status).not.toBe("cancelled");
      }
    } finally {
      cleanupFlowRepo(fixture.repo);
    }
  });
});
