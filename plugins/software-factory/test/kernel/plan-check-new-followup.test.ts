import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  FakeHarness,
  type FakeTurnHandler,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { recordedConcernId } from "../../src/core/concerns.js";
import { derive } from "../../src/kernel/derive.js";
import { outcomeExamples } from "../../src/kernel/outcome-example.js";
import { FOLD_VALIDITY_ASK } from "../../src/kernel/pm/concern-fold.js";
import { validatePlanCheck } from "../../src/kernel/plan-check.js";
import { runPlanCheckPm } from "../../src/kernel/pm.js";
import { parseTaskFile, renderTaskFile } from "../../src/kernel/tasks.js";
import type {
  Outcome,
  PlanCheckFollowUp,
  TaskFile,
} from "../../src/kernel/types.js";
import { task } from "./helpers.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  setupFlowRepo,
  whenTurn,
  writeTask,
} from "./s2-helpers.js";
import { outcome } from "./test-env.js";
import { promptWithFolder } from "./launch-folder-helpers.js";

const PLAN = [
  "# Plan",
  "",
  "## m1-shape — Plan shape",
  "",
  "- done: alpha exists.",
  "",
  "- alpha — the first file",
  "",
  "## m2-other — Other shape",
  "",
  "- done: beta exists.",
  "",
].join("\n");

const ALIASES = {
  architect: { harness: "fake", model: "fake-architect" },
  pm: { harness: "fake", model: "fake-pm" },
  implementer: { harness: "fake", model: "fake-impl" },
  reviewer: { harness: "fake", model: "fake-review" },
  "tech-lead": { harness: "fake", model: "fake-check" },
};

function check(followUps: PlanCheckFollowUp[]): Outcome {
  return outcome({
    summary: "checked",
    planCheck: { verdict: "progress", evidence: [], followUps },
  });
}

const fresh = (patch: Partial<PlanCheckFollowUp> = {}): PlanCheckFollowUp => ({
  kind: "new",
  slug: "gamma",
  milestone: "m1-shape",
  reason: "a gap inside the milestone",
  ...patch,
});

describe("plan-check new follow-up validation", () => {
  it("accepts a fresh slug under a plan milestone without a plan bullet", () => {
    expect(validatePlanCheck([PLAN], check([fresh()]))).toEqual([]);
  });

  it("rejects an unknown milestone, a missing milestone and a spent slug", () => {
    const findings = validatePlanCheck(
      [PLAN],
      check([
        fresh({ milestone: "m9-nowhere" }),
        fresh({ slug: "delta", milestone: undefined }),
        fresh({ slug: "old" }),
      ]),
      undefined,
      new Set(["old"]),
    );
    expect(findings).toHaveLength(3);
    expect(findings[0]).toContain('milestone "m9-nowhere" is no milestone');
    expect(findings[1]).toContain("names no milestone");
    expect(findings[2]).toContain('"old" is already a task');
  });

  it("accepts the tech-lead prompt's rendered outcome examples", () => {
    const { primary, alternative } = outcomeExamples("tech-lead", "any");
    for (const example of [primary, alternative]) {
      expect(validatePlanCheck([PLAN], example)).toEqual([]);
    }
  });

  it("accepts a new follow-up citing a brief concern and refuses an unknown key", () => {
    const known = new Set(["c-abc"]);
    expect(
      validatePlanCheck([PLAN], check([fresh({ concerns: ["c-abc"] })]), known),
    ).toEqual([]);
    expect(
      validatePlanCheck(
        [PLAN],
        check([fresh({ slug: "delta", concerns: ["c-ghost"] })]),
        known,
      ),
    ).toEqual([
      'follow-up "delta" cites concern id "c-ghost", which is not in the brief\'s concern list; cite an id from the brief\'s list',
    ]);
  });

  it("refuses concerns on a follow-up that is not new", () => {
    expect(
      validatePlanCheck(
        [PLAN],
        check([
          {
            kind: "amend",
            slug: "alpha",
            concerns: ["c-abc"],
            reason: "retry",
          },
        ]),
      ),
    ).toEqual([
      'follow-up "alpha" (amend) cites concerns; only a new follow-up cites concern keys',
    ]);
  });

  it("still requires a plan bullet for other kinds and bars their milestone", () => {
    const findings = validatePlanCheck(
      [PLAN],
      check([
        { kind: "amend", slug: "alpha", milestone: "m1-shape", reason: "r" },
        { kind: "cancel", slug: "ghost", reason: "r" },
      ]),
    );
    expect(findings).toHaveLength(2);
    expect(findings[0]).toContain('"ghost" has no "- ghost —" bullet');
    expect(findings[1]).toContain("only a new follow-up names one");
  });
});

describe("plan-check new follow-up routing", () => {
  async function setup(write: (taskPath: string) => void) {
    const { repo, goal } = setupFlowRepo({ aliases: ALIASES });
    const harness = new FakeHarness({ id: "fake" });
    const runtime = await makeRuntime(repo, goal, { fake: harness });
    fs.writeFileSync(path.join(runtime.store.goalDir, "plan.md"), PLAN);
    await writeTask(runtime, task("alpha", { milestone: "m1-shape" }));
    const taskPath = path.join(runtime.store.tasksDir, "gamma.md");
    const pmTurn: FakeTurnHandler = (req, ctx) => {
      write(taskPath);
      ctx.writeOutcome(
        outcome({
          summary: "routed",
          planCheckRoutes: [
            {
              slug: "gamma",
              action: fs.existsSync(taskPath) ? "continue" : "leave",
              reason: "inside the milestone",
            },
          ],
        }),
      );
      return fakeTurnResult(req);
    };
    // One handler per ladder rung: a rejected turn retries on the next rung.
    for (let rung = 0; rung < 3; rung++) {
      harness.script(pmTurn, { when: whenTurn({ step: "pm" }) });
    }
    const state = derive(
      await runtime.store.listTasks(),
      await runtime.store.listRecords(),
      runtime.configs.process.flows,
    );
    const run = () =>
      runPlanCheckPm(runtime, {
        iteration: 1,
        state,
        followUps: [fresh()],
        cwd: runtime.paths.goalCheckout,
      });
    return { repo, runtime, taskPath, run };
  }

  const gamma = (patch: Partial<TaskFile>) =>
    renderTaskFile(
      task("gamma", {
        milestone: "m1-shape",
        source: "plan-check: 1",
        ...patch,
      }),
    );

  it("lands a continued new follow-up as a milestone task with plan-check source and no base", async () => {
    const { repo, runtime, taskPath, run } = await setup((file) =>
      fs.writeFileSync(file, gamma({})),
    );
    try {
      const result = await run();
      expect(result.status).toBe("routed");
      expect(result.continued).toEqual(["gamma"]);
      const made = parseTaskFile(fs.readFileSync(taskPath, "utf8"), "gamma");
      expect(made.source).toBe("plan-check: 1");
      expect(made.milestone).toBe("m1-shape");
      expect(made.base).toBeUndefined();
      expect(await runtime.store.listTasks()).toHaveLength(2);
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("refuses a new task that names a base and writes none", async () => {
    const { repo, taskPath, run } = await setup((file) =>
      fs.writeFileSync(file, gamma({ base: "alpha" })),
    );
    try {
      const result = await run();
      expect(result.status).toBe("exhausted");
      expect(fs.existsSync(taskPath)).toBe(false);
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("refuses a new task under another milestone than the follow-up names", async () => {
    const { repo, taskPath, run } = await setup((file) =>
      fs.writeFileSync(file, gamma({ milestone: "m2-other" })),
    );
    try {
      const result = await run();
      expect(result.status).toBe("exhausted");
      expect(fs.existsSync(taskPath)).toBe(false);
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  /**
   * Routes one cited new follow-up through the PM turn, writing gamma from
   * `patch`. The concern record the brief and the checks read is seeded first.
   */
  async function routeCited(patch: (id: string) => Partial<TaskFile>) {
    const { repo, goal } = setupFlowRepo({ aliases: ALIASES });
    const harness = new FakeHarness({ id: "fake" });
    const runtime = await makeRuntime(repo, goal, { fake: harness });
    fs.writeFileSync(path.join(runtime.store.goalDir, "plan.md"), PLAN);
    await writeTask(runtime, task("alpha", { milestone: "m1-shape" }));
    const concern = {
      kind: "risk",
      text: "the gap spans the milestone",
    } as const;
    const id = recordedConcernId(concern);
    await runtime.store.appendRecord(
      {
        iteration: 1,
        slug: "alpha",
        step: "implement",
        round: 1,
        actor: "agent",
      },
      {
        ok: true,
        outcome: outcome({
          ending: { ending: "integrate" },
          summary: "alpha shipped with a gap",
          concerns: [concern],
        }),
      },
    );
    const taskPath = path.join(runtime.store.tasksDir, "gamma.md");
    let prompt = "";
    const pmTurn: FakeTurnHandler = (req, ctx) => {
      prompt = promptWithFolder(req);
      fs.writeFileSync(taskPath, gamma(patch(id)));
      ctx.writeOutcome(
        outcome({
          summary: "routed",
          planCheckRoutes: [
            {
              slug: "gamma",
              action: fs.existsSync(taskPath) ? "continue" : "leave",
              reason: "inside the milestone",
            },
          ],
        }),
      );
      return fakeTurnResult(req);
    };
    for (let rung = 0; rung < 3; rung++) {
      harness.script(pmTurn, { when: whenTurn({ step: "pm" }) });
    }
    const result = await runPlanCheckPm(runtime, {
      iteration: 1,
      state: derive(
        await runtime.store.listTasks(),
        await runtime.store.listRecords(),
        runtime.configs.process.flows,
      ),
      followUps: [fresh({ concerns: [id] })],
      cwd: runtime.paths.goalCheckout,
    });
    return { repo, runtime, taskPath, result, prompt, concern, id };
  }

  it("carries a new follow-up's cited concerns into the task file and brief", async () => {
    const { repo, taskPath, result, prompt, concern, id } = await routeCited(
      (key) => ({
        concerns: [key],
        body: `Close the gap.\nDone when: the gap is gone.\n\nthe gap spans the milestone. ${FOLD_VALIDITY_ASK}.`,
      }),
    );
    try {
      expect(result.status).toBe("routed");
      expect(result.continued).toEqual(["gamma"]);
      expect(prompt).toContain(`concern ${id}: ${concern.text}`);
      expect(prompt).toContain(FOLD_VALIDITY_ASK);
      const made = parseTaskFile(fs.readFileSync(taskPath, "utf8"), "gamma");
      expect(made.concerns).toEqual([id]);
      expect(made.body).toContain(concern.text);
      expect(made.body).toContain(FOLD_VALIDITY_ASK);
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("refuses a continued new task that drops a cited concern", async () => {
    const { repo, taskPath, result } = await routeCited(() => ({}));
    try {
      expect(result.status).toBe("exhausted");
      expect(fs.existsSync(taskPath)).toBe(false);
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("expands a cited concern into a continued new task's brief", async () => {
    const { repo, taskPath, result, concern } = await routeCited((key) => ({
      concerns: [key],
    }));
    try {
      expect(result.status).toBe("routed");
      const made = parseTaskFile(fs.readFileSync(taskPath, "utf8"), "gamma");
      expect(made.body).toContain(concern.text);
      expect(made.body).toContain(FOLD_VALIDITY_ASK);
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("leaves a new follow-up for the architect when the PM writes nothing", async () => {
    const { repo, taskPath, run } = await setup(() => undefined);
    try {
      const result = await run();
      expect(result.status).toBe("routed");
      expect(result.left).toEqual(["gamma"]);
      expect(fs.existsSync(taskPath)).toBe(false);
    } finally {
      cleanupFlowRepo(repo);
    }
  });
});
