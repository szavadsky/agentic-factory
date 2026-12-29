import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { fakeTurnResult } from "../../src/harness/fake/index.js";
import { derive } from "../../src/kernel/derive.js";
import { DEFAULT_FLOWS } from "../../src/kernel/derive-task.js";
import type { StepRecord } from "../../src/kernel/types.js";
import { unresolvedVerdictEdit } from "../../src/kernel/verdict-edit.js";
import { qaRecord, review, settlerVerdict } from "./derive-builders.js";
import { cause, rec, script, task } from "./helpers.js";
import { scriptSettler, whenTurn } from "./s2-helpers.js";
import { runDispatchScenario } from "./scenario-helpers.js";
import { outcome } from "./test-env.js";

const flow = {
  "implement-review": {
    steps: [
      { id: "implement", prompt: "implementer", alias: "implementer" },
      { id: "review", prompt: "reviewer", alias: "reviewer", review: true },
    ],
  },
} as any;

function implement(seq: number, tree: string): StepRecord {
  return rec(seq, {
    step: "implement",
    tree,
    commit: `c${seq}`,
    base: "c0",
    outcome: {
      ending: { ending: "integrate" },
      summary: "implemented",
      concerns: [],
      forward: [],
    },
  });
}

function checksOk(seq: number, tree?: string): StepRecord {
  return script(seq, {
    step: "checks",
    ok: true,
    checks: [],
    ...(tree === undefined ? {} : { tree }),
    startedAt: new Date(seq).toISOString(),
  });
}

function reviewApprove(seq: number, tree: string): StepRecord {
  return {
    ...review(seq, "approve"),
    tree,
    commit: `c${seq}`,
  };
}

/** Author tree tree-1 judged; the review then edits it (tree-2) and approves. */
function editingReview(): StepRecord[] {
  return [
    implement(1, "tree-1"),
    checksOk(2, "tree-1"),
    reviewApprove(3, "tree-2"),
  ];
}

function stateOf(records: StepRecord[], flows: any = flow) {
  return derive([task("a")], records, flows).tasks.a!;
}

describe("a verdict turn's tree edit cannot ride approval into landing", () => {
  it("holds the approval at the settler with the delta as evidence", () => {
    const state = stateOf(editingReview());
    expect(state.phase).toBe("stopped-task-settler");
    expect(state.pendingSignal?.kind).toBe("verdict-edit");
    expect(state.pendingSignal?.evidence).toContain("review seq 3");
    expect(state.pendingSignal?.evidence).toContain("tree-1 -> tree-2");
    expect(state.status).not.toBe("merged");
    expect(state.park).toBeUndefined();
  });

  it("a settler approve that does not move the tree clears it as justification", () => {
    const state = stateOf([
      ...editingReview(),
      { ...settlerVerdict(4, "approve"), tree: "tree-2", commit: "c4" },
    ]);
    expect(state.phase).toBe("merge");
    expect(state.pendingSignal).toBeUndefined();
    expect(state.park).toBeUndefined();
  });

  it("correction restoring the judged tree clears it through a fix round", () => {
    const state = stateOf([
      ...editingReview(),
      { ...settlerVerdict(4, "changes"), tree: "tree-2", commit: "c4" },
      implement(5, "tree-1"),
      checksOk(6, "tree-1"),
      reviewApprove(7, "tree-1"),
    ]);
    expect(state.phase).toBe("merge");
    expect(state.pendingSignal).toBeUndefined();
    expect(state.park).toBeUndefined();
  });

  it("a settler that edits again re-raises the signal instead of landing", () => {
    const state = stateOf([
      ...editingReview(),
      { ...settlerVerdict(4, "approve"), tree: "tree-3", commit: "c4" },
    ]);
    expect(state.phase).toBe("stopped-task-settler");
    expect(state.pendingSignal?.kind).toBe("verdict-edit");
    expect(state.pendingSignal?.evidence).toContain(
      "stopped-task-settler seq 4",
    );
  });

  it("a later verdict edit keeps the author's judged tree as the correction target", () => {
    const state = stateOf([
      ...editingReview(),
      { ...settlerVerdict(4, "approve"), tree: "tree-3", commit: "c4" },
    ]);
    expect(state.phase).toBe("stopped-task-settler");
    expect(state.pendingSignal?.kind).toBe("verdict-edit");
    // Stacked on the review's edit, but measured from the tree the
    // author actually had judged (tree-1), not the reviewer's tree-2.
    expect(state.pendingSignal?.evidence).toContain("tree-1 -> tree-3");
    expect(state.pendingSignal?.evidence).not.toContain("tree-2 -> tree-3");
    expect(state.status).not.toBe("merged");

    // Restoring only the settler's tree-2 leaves the review's delta contested.
    const partial = stateOf([
      ...editingReview(),
      { ...settlerVerdict(4, "changes"), tree: "tree-3", commit: "c4" },
      implement(5, "tree-2"),
      checksOk(6, "tree-2"),
      reviewApprove(7, "tree-2"),
    ]);
    expect(partial.phase).toBe("stopped-task-settler");
    expect(partial.pendingSignal?.kind).toBe("verdict-edit");

    const restored = stateOf([
      ...editingReview(),
      { ...settlerVerdict(4, "changes"), tree: "tree-3", commit: "c4" },
      implement(5, "tree-1"),
      checksOk(6, "tree-1"),
      reviewApprove(7, "tree-1"),
    ]);
    expect(restored.phase).toBe("merge");
    expect(restored.pendingSignal).toBeUndefined();
  });

  it("a later verdict turn restoring the judged tree clears the delta", () => {
    const state = stateOf([
      ...editingReview(),
      { ...settlerVerdict(4, "approve"), tree: "tree-1", commit: "c4" },
    ]);
    expect(state.phase).toBe("merge");
    expect(state.pendingSignal).toBeUndefined();
    expect(state.park).toBeUndefined();
  });

  it("a failed verdict turn's edit is still contested at the retry's approval", () => {
    const crashed = rec(3, {
      step: "review",
      tree: "tree-2",
      commit: "c3",
      stop: { kind: "infra", cause: "crash" },
    });
    const before = stateOf([
      implement(1, "tree-1"),
      checksOk(2, "tree-1"),
      crashed,
    ]);
    expect(before.phase).toBe("review");
    expect(before.pendingSignal).toBeUndefined();

    const state = stateOf([
      implement(1, "tree-1"),
      checksOk(2, "tree-1"),
      crashed,
      reviewApprove(4, "tree-2"),
    ]);
    expect(state.phase).toBe("stopped-task-settler");
    expect(state.pendingSignal?.kind).toBe("verdict-edit");
    expect(state.pendingSignal?.evidence).toContain("tree-1 -> tree-2");
  });

  it("reject parks with the verdict-edit cause instead of landing", () => {
    const state = stateOf([
      ...editingReview(),
      { ...settlerVerdict(4, "reject"), tree: "tree-2", commit: "c4" },
    ]);
    expect(state.phase).not.toBe("merge");
    expect(state.park?.kind).toBe("verdict-edit");
  });
});

describe("authoring edits are not verdict edits", () => {
  it("the author's own comparison file rides a clean review approval", () => {
    const state = stateOf([
      implement(1, "tree-2"),
      checksOk(2, "tree-2"),
      reviewApprove(3, "tree-2"),
    ]);
    expect(state.phase).toBe("merge");
    expect(state.pendingSignal).toBeUndefined();
  });

  it("QA's test edits are judged by checks and review, not flagged", () => {
    const qaFlow = {
      "implement-qa-review": {
        steps: [
          { id: "implement", prompt: "implementer", alias: "implementer" },
          { id: "qa", prompt: "qa", alias: "qa", qa: true },
          {
            id: "review",
            prompt: "reviewer",
            alias: "reviewer",
            review: true,
          },
        ],
      },
    } as any;
    const taskA = { ...task("a"), flow: "implement-qa-review" };
    const state = derive(
      [taskA],
      [
        implement(1, "tree-1"),
        checksOk(2, "tree-1"),
        { ...qaRecord(3, "accept"), tree: "tree-2", commit: "c3" },
        checksOk(4, "tree-2"),
        reviewApprove(5, "tree-2"),
      ],
      qaFlow,
    ).tasks.a!;
    expect(state.phase).toBe("merge");
    expect(state.pendingSignal).toBeUndefined();
  });

  it("a conflict resolution turn's edit lands without a verdict-edit signal", () => {
    const resolveFlow = {
      "implement-review-resolve": {
        steps: [
          { id: "implement", prompt: "implementer", alias: "implementer" },
          { id: "review", prompt: "reviewer", alias: "reviewer", review: true },
          { id: "resolve", prompt: "resolve", alias: "steward" },
        ],
      },
    } as any;
    const taskA = { ...task("a"), flow: "implement-review-resolve" };
    const state = derive(
      [taskA],
      [
        implement(1, "tree-1"),
        checksOk(2, "tree-1"),
        reviewApprove(3, "tree-1"),
        script(4, {
          step: "merge",
          ok: false,
          cause: cause("conflict: task.txt"),
        }),
        rec(5, {
          step: "resolve",
          tree: "tree-2",
          commit: "c5",
          outcome: {
            status: "done",
            summary: "resolved conflict",
            concerns: [],
            forward: [],
          },
        }),
        checksOk(6, "tree-2"),
      ],
      resolveFlow,
    ).tasks.a!;
    expect(state.phase).toBe("merge");
    expect(state.pendingSignal).toBeUndefined();
    expect(state.park).toBeUndefined();
  });

  it("a containment breach stays the containment signal, not a verdict edit", () => {
    const breached = {
      ...reviewApprove(3, "tree-2"),
      cause: { kind: "containment", detail: "branch switched" } as const,
    };
    const state = stateOf([
      implement(1, "tree-1"),
      checksOk(2, "tree-1"),
      breached,
    ]);
    expect(state.pendingSignal?.kind).toBe("containment");
  });
});

describe("unresolvedVerdictEdit over records", () => {
  const flowDef = DEFAULT_FLOWS["implement-review"]!;

  it("reports a review delta, and clears on restoration or justification", () => {
    const records = [
      implement(1, "tree-1"),
      { ...checksOk(2, "tree-1"), slug: "a" },
      reviewApprove(3, "tree-2"),
    ];
    expect(unresolvedVerdictEdit(records, flowDef)?.step).toBe("review");
    expect(
      unresolvedVerdictEdit([...records, implement(4, "tree-1")], flowDef),
    ).toBeUndefined();
    expect(
      unresolvedVerdictEdit(
        [
          ...records,
          {
            ...settlerVerdict(4, "approve"),
            tree: "tree-2",
            commit: "c4",
            signalKind: "verdict-edit",
          },
        ],
        flowDef,
      ),
    ).toBeUndefined();
  });

  it("covers a failed verdict turn with no outcome", () => {
    const records = [
      implement(1, "tree-1"),
      rec(2, {
        step: "review",
        tree: "tree-2",
        stop: { kind: "infra", cause: "timeout" },
      }),
    ];
    expect(unresolvedVerdictEdit(records, flowDef)?.priorTree).toBe("tree-1");
  });

  it("keeps the original judged tree across stacked verdict edits", () => {
    const records = [
      implement(1, "tree-1"),
      { ...checksOk(2, "tree-1"), slug: "a" },
      reviewApprove(3, "tree-2"),
      { ...settlerVerdict(4, "approve"), tree: "tree-3", commit: "c4" },
    ];
    // The settler's edit stacks on the review's, but the correction
    // target is still the author's judged tree-1, not tree-2.
    expect(unresolvedVerdictEdit(records, flowDef)?.priorTree).toBe("tree-1");
    expect(
      unresolvedVerdictEdit([...records, implement(5, "tree-1")], flowDef),
    ).toBeUndefined();
    expect(
      unresolvedVerdictEdit(
        [
          ...records,
          {
            ...settlerVerdict(5, "approve"),
            tree: "tree-3",
            signalKind: "verdict-edit",
          },
        ],
        flowDef,
      ),
    ).toBeUndefined();
    expect(
      unresolvedVerdictEdit(
        [
          ...records,
          {
            ...settlerVerdict(5, "approve"),
            tree: "tree-1",
            signalKind: "verdict-edit",
          },
        ],
        flowDef,
      ),
    ).toBeUndefined();
  });
});

describe("a settler-sent correction lands without the verdict turn's file", () => {
  it("review writes comparison.yaml, settler sends changes, author removes it, squash lacks it", async () => {
    await runDispatchScenario({
      tasks: [task("task", { scope: ["task.txt", "comparison.yaml"] })],
      script: (harness) => {
        harness.script(
          (req, ctx) => {
            fs.writeFileSync(path.join(req.cwd!, "task.txt"), "task\n", "utf8");
            ctx.writeOutcome(
              outcome({
                ending: { ending: "integrate" },
                summary: "implemented",
                changeSummary: "add task.txt",
              }),
            );
            return fakeTurnResult(req);
          },
          { when: whenTurn({ slug: "task", step: "implement" }) },
        );
        harness.script(
          (req, ctx) => {
            ctx.writeOutcome(
              outcome({
                ending: { ending: "integrate" },
                summary: "accepted",
                qa: { verdict: "accept" },
              }),
            );
            return fakeTurnResult(req);
          },
          { when: whenTurn({ slug: "task", step: "qa" }) },
        );
        harness.script(
          (req, ctx) => {
            fs.writeFileSync(
              path.join(req.cwd!, "comparison.yaml"),
              "left: behind\n",
              "utf8",
            );
            ctx.writeOutcome(
              outcome({
                ending: { ending: "integrate" },
                summary: "approved",
                verdict: "approve",
                changeSummary: "add task.txt",
              }),
            );
            return fakeTurnResult(req);
          },
          { when: whenTurn({ slug: "task", step: "review" }) },
        );
        scriptSettler(harness, {
          verdict: "changes",
          summary: "remove comparison.yaml left by the review turn",
        });
        harness.script(
          (req, ctx) => {
            fs.rmSync(path.join(req.cwd!, "comparison.yaml"), { force: true });
            ctx.writeOutcome(
              outcome({
                ending: { ending: "integrate" },
                summary: "removed comparison.yaml",
                changeSummary: "remove comparison.yaml",
              }),
            );
            return fakeTurnResult(req);
          },
          { when: whenTurn({ slug: "task", step: "implement" }) },
        );
        harness.script(
          (req, ctx) => {
            ctx.writeOutcome(
              outcome({
                ending: { ending: "integrate" },
                summary: "accepted",
                qa: { verdict: "accept" },
              }),
            );
            return fakeTurnResult(req);
          },
          { when: whenTurn({ slug: "task", step: "qa" }) },
        );
        harness.script(
          (req, ctx) => {
            ctx.writeOutcome(
              outcome({
                ending: { ending: "integrate" },
                summary: "approved",
                verdict: "approve",
                changeSummary: "remove comparison.yaml",
              }),
            );
            return fakeTurnResult(req);
          },
          { when: whenTurn({ slug: "task", step: "review" }) },
        );
      },
      assert: ({ records, state, checkout, repo }) => {
        expect(state.tasks.task!.status).toBe("merged");
        const byStep = (step: string) =>
          records.filter((r) => r.slug === "task" && r.step === step);
        // The stray survives in history on the task branch...
        const firstReview = byStep("review")[0]!;
        expect(firstReview.outcome?.verdict).toBe("approve");
        expect(
          repo.git(["show", `${firstReview.commit}:comparison.yaml`]).stdout,
        ).toContain("left: behind");
        // ...but the settler stopped its approval, and the squash lacks it.
        expect(byStep("stopped-task-settler")).toHaveLength(1);
        expect(byStep("stopped-task-settler")[0]!.outcome?.verdict).toBe(
          "changes",
        );
        expect(fs.existsSync(path.join(checkout, "comparison.yaml"))).toBe(
          false,
        );
        expect(fs.readFileSync(path.join(checkout, "task.txt"), "utf8")).toBe(
          "task\n",
        );
        expect(byStep("park")).toHaveLength(0);
        const merge = byStep("merge")[0]!;
        expect(merge.seq).toBeGreaterThan(
          byStep("stopped-task-settler")[0]!.seq,
        );
      },
    });
  });
});
