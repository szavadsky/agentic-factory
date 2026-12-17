import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { derive } from "../../src/kernel/derive.js";
import { planBulletEditFindings, runStallPm } from "../../src/kernel/pm.js";
import {
  openTaskTexts,
  storePlanBulletBaseline,
} from "../../src/kernel/pm/plan-bullets.js";
import { onlyDepsChanged } from "../../src/kernel/pm/routes/plan-check-deps.js";
import { scriptMeta } from "../../src/kernel/record.js";
import type { BulletBaseline } from "../../src/kernel/pm/plan-sessions-types.js";
import { FOLD_VALIDITY_ASK } from "../../src/kernel/pm/concern-fold.js";
import { parseTaskFile, renderTaskFile } from "../../src/kernel/tasks.js";
import { CONCERN_ID, CONCERN_TEXT, recordRisk } from "./concern-fixtures.js";
import { simpleTask } from "./e2e-helpers.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  setupFlowRepo,
  whenTurn,
} from "./s2-helpers.js";
import { cause } from "./helpers.js";
import { outcome } from "./test-env.js";

const STARTED_RULE =
  'amend its task file in place and bump "revision": the branch is kept';

interface Fixture {
  repo: ReturnType<typeof setupFlowRepo>["repo"];
  runtime: Awaited<ReturnType<typeof makeRuntime>>;
  harness: FakeHarness;
  freshState: () => Promise<ReturnType<typeof derive>>;
  findingsNow: () => Promise<string[]>;
  writePlan: (text: string) => void;
}

async function fixtureWith(opts: {
  plan: string;
  baseline: BulletBaseline;
  tasks: Record<string, string>;
  park?: readonly string[];
  started?: readonly string[];
}): Promise<Fixture> {
  const { repo, goal } = setupFlowRepo({});
  const harness = new FakeHarness({ id: "fake" });
  const runtime = await makeRuntime(repo, goal, { fake: harness });
  const planPath = path.join(runtime.store.goalDir, "plan.md");
  const writePlan = (text: string): void => {
    fs.writeFileSync(planPath, text, "utf8");
  };
  writePlan(opts.plan);
  for (const [slug, text] of Object.entries(opts.tasks)) {
    fs.writeFileSync(
      path.join(runtime.store.tasksDir, `${slug}.md`),
      text,
      "utf8",
    );
  }
  for (const slug of opts.started ?? []) {
    await runtime.store.appendRecord(
      { iteration: 1, slug, step: "implement", round: 1, actor: "agent" },
      { ok: true },
    );
  }
  for (const slug of opts.park ?? []) {
    await runtime.store.appendRecord(
      scriptMeta(1, "park", { slug, round: 1 }),
      { ok: true, cause: cause("failed: runner crashed") },
    );
  }
  await runtime.store.iterations.write(
    1,
    "plan-bullets.json",
    `${JSON.stringify(opts.baseline, null, 2)}\n`,
  );
  const freshState = async (): Promise<ReturnType<typeof derive>> =>
    derive(
      await runtime.store.listTasks(),
      await runtime.store.listRecords(),
      runtime.configs.process.flows,
    );
  const findingsNow = async (): Promise<string[]> => {
    const findings = await planBulletEditFindings(
      runtime,
      await runtime.store.listTasks(),
      await freshState(),
    );
    return findings.map((finding) => finding.finding);
  };
  return { repo, runtime, harness, freshState, findingsNow, writePlan };
}

describe("parked predecessors, ready-started tasks, and baseline advances", () => {
  it("produces no amend request for a parked predecessor; its successor is still checked", async () => {
    const oldPlan =
      "# Plan\n\n- alpha — Create alpha.\n  - order: at once.\n- beta — Create beta.\n  - order: at once.\n";
    const fixture = await fixtureWith({
      plan: oldPlan,
      baseline: {
        plans: {
          "plan.md": {
            alpha: "- alpha — Create alpha.\n  - order: at once.\n",
            beta: "- beta — Create beta.\n  - order: at once.\n",
          },
        },
        revisions: { alpha: 0, beta: 0 },
      },
      tasks: {
        alpha: simpleTask("alpha", "alpha.txt"),
        beta: simpleTask("beta", "beta.txt").replace(
          "source: plan",
          "base: alpha\nsource: plan",
        ),
      },
      park: ["alpha"],
      started: ["alpha"],
    });
    try {
      const state = await fixture.freshState();
      expect(state.tasks.alpha?.status).toBe("parked");
      fixture.writePlan(
        oldPlan
          .replace(
            "- alpha — Create alpha.\n  - order: at once.\n",
            "- alpha — superseded.\n",
          )
          .replace(
            "beta.\n  - order: at once.",
            "beta.\n  - order: after gamma.",
          ),
      );
      const findings = await fixture.findingsNow();
      expect(findings).toHaveLength(1);
      expect(findings[0]).toContain('"beta"');
      expect(findings[0]).not.toContain('"alpha"');
    } finally {
      cleanupFlowRepo(fixture.repo);
    }
  }, 300_000);

  it("milestone drift alone does not re-derive a ready task with prior turns; a bullet amendment is retained", async () => {
    const oldPlan =
      "# Plan\n\n## m1 — Followthrough.\ndirection: Build alpha first.\n\n- alpha — Create alpha.\n  - order: at once.\n";
    const fixture = await fixtureWith({
      plan: oldPlan,
      baseline: {
        plans: {
          "plan.md": {
            alpha: "- alpha — Create alpha.\n  - order: at once.\n",
          },
        },
        texts: { "plan.md": oldPlan },
        revisions: { alpha: 0 },
      },
      tasks: {
        alpha: simpleTask("alpha", "alpha.txt").replace(
          "source: plan",
          "milestone: m1\nsource: plan",
        ),
      },
      started: ["alpha"],
    });
    try {
      const state = await fixture.freshState();
      expect(state.tasks.alpha?.status).toBe("ready");
      expect(state.tasks.alpha?.started).toBe(true);
      fixture.writePlan(
        oldPlan.replace(
          "direction: Build alpha first.",
          "direction: Build beta first.",
        ),
      );
      expect(await fixture.findingsNow()).toEqual([]);
      fixture.writePlan(
        oldPlan
          .replace(
            "direction: Build alpha first.",
            "direction: Build beta first.",
          )
          .replace("order: at once.", "order: after beta."),
      );
      const findings = await fixture.findingsNow();
      expect(findings).toHaveLength(1);
      expect(findings[0]).toContain(STARTED_RULE);
    } finally {
      cleanupFlowRepo(fixture.repo);
    }
  }, 300_000);

  it("a deps-only application advances the baseline once; a real edit after still reports", async () => {
    const oldPlan =
      "# Plan\n\n- alpha — Create alpha.\n  - order: at once.\n- beta — Create beta.\n  - order: at once.\n- gamma — Create gamma.\n  - order: at once.\n";
    const fixture = await fixtureWith({
      plan: oldPlan,
      baseline: {
        plans: {
          "plan.md": {
            alpha: "- alpha — Create alpha.\n  - order: at once.\n",
            beta: "- beta — Create beta.\n  - order: at once.\n",
            gamma: "- gamma — Create gamma.\n  - order: at once.\n",
          },
        },
        revisions: { alpha: 0, beta: 0, gamma: 0 },
      },
      tasks: {
        alpha: simpleTask("alpha", "alpha.txt"),
        beta: simpleTask("beta", "beta.txt", { deps: ["alpha"] }),
        gamma: simpleTask("gamma", "gamma.txt"),
      },
    });
    try {
      const { runtime } = fixture;
      const editedPlan = oldPlan.replace(
        "beta.\n  - order: at once.",
        "beta.\n  - order: after gamma.",
      );
      fixture.writePlan(editedPlan);
      expect(await fixture.findingsNow()).toHaveLength(1);
      const before = await runtime.store.tasks.texts();
      const betaPath = path.join(runtime.store.tasksDir, "beta.md");
      fs.writeFileSync(
        betaPath,
        fs
          .readFileSync(betaPath, "utf8")
          .replace("deps: [alpha]", "deps: [gamma]"),
        "utf8",
      );
      const after = await runtime.store.tasks.texts();
      const depsOnly = new Set(
        [...before.keys()].filter((slug) =>
          onlyDepsChanged(
            before.get(slug) ?? "",
            after.get(slug) ?? "",
            slug,
            runtime.configs.process.taskTypes,
          ),
        ),
      );
      expect([...depsOnly]).toEqual(["beta"]);
      await storePlanBulletBaseline(
        runtime,
        2,
        [{ rel: "plan.md", text: editedPlan }],
        openTaskTexts(
          after,
          await fixture.freshState(),
          runtime.configs.process.taskTypes,
        ),
        undefined,
        { kind: "goal" },
        depsOnly,
      );
      expect(await fixture.findingsNow()).toEqual([]);
      fixture.writePlan(
        editedPlan.replace("Create beta.", "Create beta well."),
      );
      const findings = await fixture.findingsNow();
      expect(findings).toHaveLength(1);
      expect(findings[0]).toContain('"beta"');
    } finally {
      cleanupFlowRepo(fixture.repo);
    }
  }, 300_000);
});

describe("baseline advances, folds, and stall rollback", () => {
  it("a deps-only application advances a matching order-only rewrite but retains a mixed edit", async () => {
    const oldPlan =
      "# Plan\n\n- alpha — Create alpha.\n  - order: at once.\n- beta — Create beta.\n  - order: at once.\n- gamma — Create gamma.\n  - order: at once.\n";
    const fixture = await fixtureWith({
      plan: oldPlan,
      baseline: {
        plans: {
          "plan.md": {
            alpha: "- alpha — Create alpha.\n  - order: at once.\n",
            beta: "- beta — Create beta.\n  - order: at once.\n",
            gamma: "- gamma — Create gamma.\n  - order: at once.\n",
          },
        },
        revisions: { alpha: 0, beta: 0, gamma: 0 },
      },
      tasks: {
        alpha: simpleTask("alpha", "alpha.txt"),
        beta: simpleTask("beta", "beta.txt", { deps: ["alpha"] }),
        gamma: simpleTask("gamma", "gamma.txt"),
      },
    });
    try {
      const { runtime } = fixture;
      const editedPlan = oldPlan
        .replace(
          "- beta — Create beta.\n  - order: at once.\n",
          "- beta — Create beta well.\n  - order: after gamma.\n",
        )
        .replace(
          "- gamma — Create gamma.\n  - order: at once.\n",
          "- gamma — Create gamma.\n  - order: after beta.\n",
        );
      fixture.writePlan(editedPlan);
      expect(await fixture.findingsNow()).toHaveLength(2);
      const before = await runtime.store.tasks.texts();
      const betaPath = path.join(runtime.store.tasksDir, "beta.md");
      fs.writeFileSync(
        betaPath,
        fs
          .readFileSync(betaPath, "utf8")
          .replace("deps: [alpha]", "deps: [gamma]"),
        "utf8",
      );
      const gammaPath = path.join(runtime.store.tasksDir, "gamma.md");
      fs.writeFileSync(
        gammaPath,
        fs.readFileSync(gammaPath, "utf8").replace("deps: []", "deps: [beta]"),
        "utf8",
      );
      const after = await runtime.store.tasks.texts();
      const depsOnly = new Set(
        [...before.keys()].filter((slug) =>
          onlyDepsChanged(
            before.get(slug) ?? "",
            after.get(slug) ?? "",
            slug,
            runtime.configs.process.taskTypes,
          ),
        ),
      );
      expect([...depsOnly].sort()).toEqual(["beta", "gamma"]);
      await storePlanBulletBaseline(
        runtime,
        2,
        [{ rel: "plan.md", text: editedPlan }],
        openTaskTexts(
          after,
          await fixture.freshState(),
          runtime.configs.process.taskTypes,
        ),
        undefined,
        { kind: "goal" },
        depsOnly,
      );
      const findings = await fixture.findingsNow();
      expect(findings).toHaveLength(1);
      expect(findings[0]).toContain('"beta"');
      const baselineText = await runtime.store.iterations.read(
        2,
        "plan-bullets.json",
      );
      const baseline = JSON.parse(baselineText ?? "{}") as {
        plans: Record<string, Record<string, string>>;
      };
      expect(baseline.plans["plan.md"]?.beta).toContain("order: at once.");
      expect(baseline.plans["plan.md"]?.gamma).toContain("order: after beta.");
    } finally {
      cleanupFlowRepo(fixture.repo);
    }
  }, 300_000);

  it("an unrelated concern fold does not consume a pending plan edit", async () => {
    const oldPlan =
      "# Plan\n\n- alpha — Create alpha.\n  - order: at once.\n- gamma — Create gamma.\n  - order: at once.\n";
    const fixture = await fixtureWith({
      plan: oldPlan,
      baseline: {
        plans: {
          "plan.md": {
            alpha: "- alpha — Create alpha.\n  - order: at once.\n",
            gamma: "- gamma — Create gamma.\n  - order: at once.\n",
          },
        },
        revisions: { alpha: 0, gamma: 0 },
      },
      tasks: {
        alpha: simpleTask("alpha", "alpha.txt"),
        gamma: simpleTask("gamma", "gamma.txt"),
      },
    });
    try {
      const { runtime } = fixture;
      fixture.writePlan(
        oldPlan.replace("order: at once.", "order: after beta."),
      );
      expect(await fixture.findingsNow()).toHaveLength(1);
      await recordRisk(runtime, "gamma", CONCERN_TEXT);
      const state = await fixture.freshState();
      expect(state.tasks.alpha?.started).toBeFalsy();
      fixture.harness.script(
        (req, ctx) => {
          const file = path.join(runtime.store.tasksDir, "alpha.md");
          const current = parseTaskFile(fs.readFileSync(file, "utf8"), "alpha");
          fs.writeFileSync(
            file,
            renderTaskFile({
              ...current,
              concerns: [CONCERN_ID],
              revision: 1,
              body: `${current.body}\n\nFolded ${CONCERN_ID}: ${CONCERN_TEXT}. ${FOLD_VALIDITY_ASK}.`,
            }),
            "utf8",
          );
          ctx.writeOutcome(
            outcome({ summary: "folded the concern into alpha" }),
          );
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "pm" }) },
      );
      await runStallPm(runtime, {
        iteration: 1,
        state,
        slugs: [],
        cwd: runtime.paths.goalCheckout,
      });
      const baselineText = await runtime.store.iterations.read(
        1,
        "plan-bullets.json",
      );
      const baseline = JSON.parse(baselineText ?? "{}") as {
        revisions?: Record<string, number>;
        plans: Record<string, Record<string, string>>;
      };
      expect(baseline.revisions?.alpha).toBe(1);
      expect(baseline.plans["plan.md"]?.alpha).toContain("order: at once.");
      const findings = await fixture.findingsNow();
      expect(findings).toHaveLength(1);
      expect(findings[0]).toContain('"alpha"');
    } finally {
      cleanupFlowRepo(fixture.repo);
    }
  }, 300_000);

  it("a stall rollback preserves derive work without asking the stall turn to redo it", async () => {
    const fixture = await fixtureWith({
      plan: "# Plan\n\n- alpha — Create alpha.\n  - order: at once.\n",
      baseline: {
        plans: {
          "plan.md": {
            alpha: "- alpha — Create alpha.\n  - order: at once.\n",
          },
        },
        revisions: { alpha: 0 },
      },
      tasks: { alpha: simpleTask("alpha", "alpha.txt") },
      park: ["alpha"],
      started: ["alpha"],
    });
    try {
      const { runtime } = fixture;
      const alphaPath = path.join(runtime.store.tasksDir, "alpha.md");
      const deriveText = fs.readFileSync(alphaPath, "utf8");
      let pmCalls = 0;
      fixture.harness.script(
        (req, ctx) => {
          pmCalls += 1;
          if (pmCalls === 1) {
            fs.writeFileSync(
              alphaPath,
              deriveText.replace(
                "Create alpha.txt.",
                "Create alpha rewritten.",
              ),
              "utf8",
            );
          }
          ctx.writeOutcome(
            outcome({
              summary: `stall rung ${pmCalls}`,
              stallRoutes: [
                {
                  slug: "alpha",
                  action: "leave",
                  reason: "needs the architect",
                },
              ],
            }),
          );
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "pm" }), fallback: true },
      );
      const result = await runStallPm(runtime, {
        iteration: 1,
        state: await fixture.freshState(),
        slugs: ["alpha"],
        cwd: runtime.paths.goalCheckout,
      });
      expect(result.left).toEqual(["alpha"]);
      expect(pmCalls).toBe(2);
      expect(fs.readFileSync(alphaPath, "utf8")).toBe(deriveText);
    } finally {
      cleanupFlowRepo(fixture.repo);
    }
  }, 300_000);
});
