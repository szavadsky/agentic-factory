import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { runBoundary } from "../../src/kernel/boundary.js";
import {
  contextDataRelPath,
  contextPackRelPath,
} from "../../src/kernel/context-pack.js";
import {
  PLAN_RETURN_STEP,
  PLAN_REVIEW_STEP,
} from "../../src/kernel/plan-review.js";
import { latestPlanReview } from "../../src/kernel/plan-review-latest.js";
import type { Outcome } from "../../src/kernel/types.js";
import { rec } from "./helpers.js";
import {
  ALIASES,
  FINDINGS,
  SHARED_REVIEW_FLOWS,
  reviewed,
} from "./plan-review-fixtures.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  setupFlowRepo,
  whenTurn,
} from "./s2-helpers.js";
import { outcome } from "./test-env.js";

describe("custom step notes reach the next pack", () => {
  const note = {
    planLine: "plan.md",
    finding: "reorder the migration bullets",
  };
  const stepRecord = (seq: number, planReview: Outcome["planReview"]) =>
    rec(seq, {
      slug: undefined,
      iteration: 4,
      step: "security-pass",
      alias: "researcher",
      outcome: reviewed("step", planReview!),
    });

  it("carries a notes-only step's notes, tagged, with no plan-review record", () => {
    const pack = latestPlanReview([
      stepRecord(1, { technical: [], planNotes: [note] }),
    ]);
    expect(pack?.technical).toEqual([]);
    expect(pack?.planNotes).toEqual([{ ...note, source: "security-pass" }]);
  });

  it("lists step notes beside plan-review notes", () => {
    const review = rec(1, {
      slug: undefined,
      iteration: 4,
      step: PLAN_REVIEW_STEP,
      alias: "plan-reviewer",
      outcome: reviewed("review", {
        technical: [],
        planNotes: [FINDINGS.planNotes[0]!],
      }),
    });
    const pack = latestPlanReview([
      review,
      stepRecord(2, { technical: [], planNotes: [note] }),
    ]);
    expect(pack?.planNotes.map((entry) => entry.finding)).toEqual([
      FINDINGS.planNotes[0]!.finding,
      note.finding,
    ]);
  });

  it("keeps a findings-plus-notes step's notes until the return marks them", () => {
    const step = stepRecord(1, {
      technical: [FINDINGS.technical[0]!],
      planNotes: [note],
    });
    const pack = latestPlanReview([step]);
    expect(pack?.technical).toHaveLength(1);
    expect(pack?.planNotes).toHaveLength(1);
    const answered = rec(2, {
      slug: undefined,
      iteration: 4,
      step: PLAN_RETURN_STEP,
      alias: "architect",
      outcome: outcome({
        summary: "addressed",
        planReviewMarks: [
          { finding: 1, mark: "helpful" },
          { finding: 2, mark: "helpful" },
        ],
      }) as Outcome,
    });
    expect(latestPlanReview([step, answered])).toBeUndefined();
  });

  it("ignores a custom step that delivered no planReview", () => {
    const plain = rec(1, {
      slug: undefined,
      iteration: 4,
      step: "security-pass",
      outcome: outcome({ summary: "nothing" }) as Outcome,
    });
    expect(latestPlanReview([plain])).toBeUndefined();
  });
});

describe("a custom step's notes in the rendered pack", () => {
  /** Iteration 1's architect edits the plan so the plan review runs. */
  function scriptArchitect(harness: FakeHarness, planPath: string): void {
    harness.script((req, ctx) => {
      fs.appendFileSync(planPath, "\n## alpha\n", "utf8");
      ctx.writeOutcome(outcome({ summary: "planned", decision: "continue" }));
      return fakeTurnResult(req);
    });
  }

  function scriptStep(
    harness: FakeHarness,
    step: string,
    delivery: Outcome["planReview"],
  ): void {
    harness.script(
      (req, ctx) => {
        ctx.writeOutcome(reviewed(step, delivery!));
        return fakeTurnResult(req);
      },
      { when: whenTurn({ step }) },
    );
  }

  function scriptPm(harness: FakeHarness): void {
    harness.script((req, ctx) => {
      ctx.writeOutcome(outcome({ summary: "no tasks to file" }));
      return fakeTurnResult(req);
    });
  }

  /** Reads the next consult's pack inside its architect turn, then ends the launch. */
  function scriptNextArchitect(
    harness: FakeHarness,
    runtime: Awaited<ReturnType<typeof makeRuntime>>,
    assert: (pack: string, findings: string[]) => void,
  ): void {
    harness.script((req, ctx) => {
      type Finding = { planLine: string; finding: string; source?: string };
      const read = (rel: string) =>
        fs.readFileSync(path.join(runtime.store.goalDir, rel), "utf8");
      const { planReview } = JSON.parse(read(contextDataRelPath(2))) as {
        planReview: { technical: Finding[]; planNotes: Finding[] };
      };
      assert(
        read(contextPackRelPath(2)),
        [...planReview.technical, ...planReview.planNotes].map(
          (finding) =>
            `${finding.source ? `[${finding.source}] ` : ""}${finding.planLine} — ${finding.finding}`,
        ),
      );
      ctx.writeOutcome(outcome({ summary: "read the pack", decision: "done" }));
      return fakeTurnResult(req);
    });
  }

  async function runFirstConsult(
    architectReturn: "never" | "on-technical-concerns",
    planNotes: NonNullable<Outcome["planReview"]>["planNotes"],
    stepNotes: NonNullable<Outcome["planReview"]>["planNotes"],
    stepTechnical: NonNullable<Outcome["planReview"]>["technical"],
  ) {
    const { repo, goal } = setupFlowRepo({
      aliases: {
        ...ALIASES,
        "pack-preparer": { harness: "fake", model: "fake-pack-prep" },
      },
      process: {
        architecture: { flows: SHARED_REVIEW_FLOWS, architectReturn },
      },
    });
    const harness = new FakeHarness({ id: "fake" });
    const runtime = await makeRuntime(repo, goal, { fake: harness });
    const planPath = path.join(runtime.store.goalDir, "plan.md");
    fs.writeFileSync(planPath, "# Plan\n\n- alpha\n", "utf8");
    scriptArchitect(harness, planPath);
    scriptStep(harness, "codereview", {
      technical: stepTechnical,
      planNotes: stepNotes,
    });
    scriptStep(harness, PLAN_REVIEW_STEP, {
      technical: [],
      planNotes,
    });
    scriptPm(harness);
    const first = await runBoundary(runtime, {
      relaunch: false,
      launchReason: "relaunch",
    });
    expect(first.decision).toBe("continue");
    return { repo, runtime, harness };
  }

  it("carries a notes-only step into the next consult's pack with no return turn", async () => {
    const { repo, runtime, harness } = await runFirstConsult(
      "on-technical-concerns",
      [{ planLine: "plan.md:40", finding: "the done-when names no command" }],
      [{ planLine: "plan.md:40", finding: "reorder the migration bullets" }],
      [],
    );
    try {
      const records = await runtime.store.listRecords();
      expect(records.some((record) => record.step === PLAN_RETURN_STEP)).toBe(
        false,
      );
      expect(
        records.find((record) => record.step === "codereview")?.outcome
          ?.planReview?.planNotes,
      ).toEqual([
        { planLine: "plan.md:40", finding: "reorder the migration bullets" },
      ]);
      scriptNextArchitect(harness, runtime, (pack, findings) => {
        expect(pack).toContain("## Plan review");
        expect(pack).toContain("(#planReview)");
        expect(findings).toContain(
          "plan.md:40 — the done-when names no command",
        );
        expect(findings).toContain(
          "[codereview] plan.md:40 — reorder the migration bullets",
        );
      });
      const next = await runBoundary(runtime, {
        relaunch: false,
        iteration: 2,
      });
      expect(next.decision).toBe("done");
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("packs a findings-plus-notes step's notes beside its technical finding when no return runs", async () => {
    const { repo, runtime, harness } = await runFirstConsult(
      "never",
      [],
      [{ planLine: "plan.md:9", finding: "name the migration's test" }],
      [
        {
          planLine: "plan.md:3",
          finding: "the merged code skips the retry path",
        },
      ],
    );
    try {
      const records = await runtime.store.listRecords();
      expect(records.some((record) => record.step === PLAN_RETURN_STEP)).toBe(
        false,
      );
      scriptNextArchitect(harness, runtime, (pack, findings) => {
        expect(pack).toContain("(#planReview)");
        expect(findings).toContain(
          "[codereview] plan.md:3 — the merged code skips the retry path",
        );
        expect(findings).toContain(
          "[codereview] plan.md:9 — name the migration's test",
        );
      });
      const next = await runBoundary(runtime, {
        relaunch: false,
        iteration: 2,
      });
      expect(next.decision).toBe("done");
    } finally {
      cleanupFlowRepo(repo);
    }
  });
});
