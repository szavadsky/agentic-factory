import { describe, expect, it } from "bun:test";
import {
  bulletDeltaDepsOnly,
  bulletEditFindings,
  bulletEdits,
  milestoneDeltaDepsOnly,
  milestoneEdits,
  orderTargets,
  planDiffIgnoredSlugs,
} from "../../src/kernel/pm/plan-bullet-edits.js";
import { concernWrites } from "../../src/kernel/pm/routes/concern-funnel.js";
import { FOLD_VALIDITY_ASK } from "../../src/kernel/pm/concern-fold.js";
import { parseTaskFile, renderTaskFile } from "../../src/kernel/tasks.js";
import type { State } from "../../src/kernel/types.js";
import type {
  BulletEdit,
  OpenTask,
  PlanText,
} from "../../src/kernel/pm/plan-bullets-types.js";
import type { BulletBaseline } from "../../src/kernel/pm/plan-sessions-types.js";

describe("ordinary revision demands on predecessors (pure)", () => {
  const ALPHA_OLD = "- alpha — Create alpha.\n  - order: at once.\n";
  const BETA_OLD = "- beta — Create beta.\n  - order: at once.\n";
  const plansOf = (text: string): PlanText[] => [{ rel: "plan.md", text }];
  const slugsOf = (edits: readonly BulletEdit[]): string[] =>
    edits.map((edit) => edit.slug);
  const baselineFor = (
    revisions: Readonly<Record<string, number>>,
  ): BulletBaseline => ({
    plans: { "plan.md": { alpha: ALPHA_OLD, beta: BETA_OLD } },
    revisions: { ...revisions },
  });
  const taskOf = (
    overrides: Partial<OpenTask> & { slug: string },
  ): OpenTask => ({
    status: "pending",
    started: false,
    revision: 0,
    ...overrides,
  });

  it("excludes a superseded predecessor and still checks its successor", () => {
    const tasks: OpenTask[] = [
      taskOf({
        slug: "alpha",
        status: "parked",
        started: true,
        supersededBy: "beta",
      }),
      taskOf({ slug: "beta", base: "alpha" }),
    ];
    const current = plansOf(
      "# Plan\n\n- alpha — superseded.\n- beta — Create beta.\n  - order: after gamma.\n",
    );
    expect(
      slugsOf(bulletEdits(current, tasks, baselineFor({ alpha: 0, beta: 0 }))),
    ).toEqual(["beta"]);
  });

  it("excludes a parked predecessor carried by an active successor", () => {
    const tasks: OpenTask[] = [
      taskOf({ slug: "alpha", status: "parked", started: true }),
      taskOf({ slug: "beta", base: "alpha" }),
    ];
    const current = plansOf(
      "# Plan\n\n- alpha — superseded.\n- beta — Create beta.\n  - order: after gamma.\n",
    );
    expect(
      slugsOf(bulletEdits(current, tasks, baselineFor({ alpha: 0, beta: 0 }))),
    ).toEqual(["beta"]);
  });

  it("retains the demand for a parked task with no successor, as a branch-keeping amend", () => {
    const tasks: OpenTask[] = [
      taskOf({ slug: "alpha", status: "parked", started: true }),
    ];
    const current = plansOf(
      "# Plan\n\n- alpha — Create alpha.\n  - order: after beta.\n",
    );
    const edits = bulletEdits(
      current,
      tasks,
      baselineFor({ alpha: 0, beta: 0 }),
    );
    expect(slugsOf(edits)).toEqual(["alpha"]);
    expect(edits[0]?.unstarted).toBe(false);
    expect(bulletEditFindings(edits)[0]?.finding).toContain("branch is kept");
  });

  it("keeps a real open edit until re-derived, then advances", () => {
    const current = plansOf(
      "# Plan\n\n- alpha — Create alpha.\n  - order: after beta.\n",
    );
    const before = bulletEdits(
      current,
      [taskOf({ slug: "alpha" })],
      baselineFor({ alpha: 0, beta: 0 }),
    );
    expect(slugsOf(before)).toEqual(["alpha"]);
    expect(before[0]?.unstarted).toBe(true);
    const after = bulletEdits(
      current,
      [taskOf({ slug: "alpha", revision: 1 })],
      baselineFor({ alpha: 0, beta: 0 }),
    );
    expect(after).toEqual([]);
  });

  it("reports no missing-bullet demand for a superseded predecessor", () => {
    const tasks: OpenTask[] = [
      taskOf({
        slug: "alpha",
        status: "parked",
        started: true,
        supersededBy: "beta",
      }),
      taskOf({ slug: "beta", base: "alpha" }),
    ];
    const current = plansOf(`# Plan\n\n${BETA_OLD}`);
    expect(
      bulletEdits(current, tasks, baselineFor({ alpha: 0, beta: 0 })),
    ).toEqual([]);
  });

  it("applies milestone drift only to never-started work, ready with prior turns included", () => {
    const oldPlan =
      "# Plan\n\n## m1 — Followthrough.\ndirection: Build alpha first.\n\n- alpha — Create alpha.\n  - order: at once.\n";
    const newPlan = oldPlan.replace(
      "direction: Build alpha first.",
      "direction: Build beta first.",
    );
    const baseline: BulletBaseline = {
      plans: { "plan.md": { alpha: ALPHA_OLD } },
      texts: { "plan.md": oldPlan },
      revisions: { alpha: 0 },
    };
    const known = new Set(["plan.md"]);
    const started = taskOf({
      slug: "alpha",
      status: "ready",
      started: true,
      milestone: "m1",
    });
    expect(
      milestoneEdits(plansOf(newPlan), [started], baseline, known),
    ).toEqual([]);
    const bulletResult = bulletEdits(
      plansOf(newPlan.replace("order: at once.", "order: after beta.")),
      [started],
      baseline,
    );
    expect(slugsOf(bulletResult)).toEqual(["alpha"]);
    expect(bulletResult[0]?.unstarted).toBe(false);
    const unstarted = taskOf({
      slug: "alpha",
      status: "ready",
      started: false,
      milestone: "m1",
    });
    const milestoneResult = milestoneEdits(
      plansOf(newPlan),
      [unstarted],
      baseline,
      known,
    );
    expect(slugsOf(milestoneResult)).toEqual(["alpha"]);
    expect(milestoneResult[0]?.origin).toBe("milestone");
  });

  it("ignores closed, superseded, and parked base-ancestors in the plan diff, but not the active successor", () => {
    const state = {
      tasks: {
        alpha: { status: "parked" },
        beta: { status: "ready", base: "alpha" },
        gamma: { status: "parked", supersededBy: "beta" },
        delta: { status: "merged" },
      },
    } as unknown as State;
    const ignored = planDiffIgnoredSlugs(state);
    expect(ignored.has("alpha")).toBe(true);
    expect(ignored.has("gamma")).toBe(true);
    expect(ignored.has("delta")).toBe(true);
    expect(ignored.has("beta")).toBe(false);
  });

  it("refuses a concern fold into a ready task that has started, allows it when unstarted", () => {
    const baseText = [
      "---",
      "slug: alpha",
      "title: Create alpha.txt.",
      "kind: task",
      "flow: implement",
      "deps: []",
      "source: plan",
      "---",
      "",
      "Create alpha.txt.",
      "",
      "Done when: alpha.txt exists.",
      "",
    ].join("\n");
    const before = parseTaskFile(baseText, "alpha");
    const folded = parseTaskFile(
      renderTaskFile({
        ...before,
        concerns: ["c1"],
        body: `${before.body}\n\nFolded c1: some text. ${FOLD_VALIDITY_ASK}.`,
      }),
      "alpha",
    );
    const writesFor = (started: boolean) =>
      concernWrites({
        iteration: 1,
        state: {
          tasks: { alpha: { status: "ready", started } },
        } as unknown as State,
        before: new Map([["alpha", baseText]]),
        tasks: [folded],
        keys: new Set(["c1"]),
        texts: new Map([["c1", "some text"]]),
        taskTypes: undefined,
      });
    expect(
      writesFor(true).findings.some(
        (f) => f.includes("fold-pending") && f.includes("has started"),
      ),
    ).toBe(true);
    expect(writesFor(false).findings).toEqual([]);
  });

  it("a bullet delta is deps-only only when just its order line changed", () => {
    const orderOnly = ALPHA_OLD.replace(
      "order: at once.",
      "order: after beta.",
    );
    expect(bulletDeltaDepsOnly(ALPHA_OLD, orderOnly)).toBe(true);
    const instructionAndOrder = orderOnly.replace(
      "Create alpha.",
      "Create alpha differently.",
    );
    expect(bulletDeltaDepsOnly(ALPHA_OLD, instructionAndOrder)).toBe(false);
    const instructionOnly = ALPHA_OLD.replace(
      "Create alpha.",
      "Create alpha differently.",
    );
    expect(bulletDeltaDepsOnly(ALPHA_OLD, instructionOnly)).toBe(false);
  });

  it("orderTargets reads at-once, single and multiple after slugs, and rejects unknown forms", () => {
    const bulletWithOrder = (orderLine: string): string =>
      `- alpha — Create alpha.\n  - ${orderLine}\n`;
    expect(orderTargets(bulletWithOrder("order: at once."))).toEqual([]);
    expect(orderTargets(bulletWithOrder("order: after gamma."))).toEqual([
      "gamma",
    ]);
    expect(orderTargets(bulletWithOrder("order: after gamma, delta."))).toEqual(
      ["gamma", "delta"],
    );
    expect(orderTargets("- alpha — Create alpha.\n")).toEqual([]);
    expect(orderTargets(bulletWithOrder("order: whenever."))).toBeUndefined();
  });

  it("a milestone delta is deps-only only when just its after line changed", () => {
    const milestoneOld =
      "## m1 — Followthrough.\ndirection: Build alpha first.\nafter: m0.\n";
    const afterOnly = milestoneOld.replace("after: m0.", "after: m2.");
    expect(milestoneDeltaDepsOnly(milestoneOld, afterOnly)).toBe(true);
    const directionChanged = afterOnly.replace(
      "direction: Build alpha first.",
      "direction: Build beta first.",
    );
    expect(milestoneDeltaDepsOnly(milestoneOld, directionChanged)).toBe(false);
  });
});
