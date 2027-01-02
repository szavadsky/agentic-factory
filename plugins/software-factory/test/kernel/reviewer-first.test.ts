/**
 * Reviewer-first concern gating: a concern raised inside a task flow reaches
 * the PM only after the last step that filters it answers at the task's
 * current revision, or the task has ended. Gating problems and `moot` go at
 * once.
 */

import { describe, expect, it } from "bun:test";
import { concernsToJudge } from "../../src/kernel/pm/holds.js";
import type {
  FlowDefinition,
  StepRecord,
  TaskFile,
} from "../../src/kernel/types.js";
import { CONCERN_ID, CONCERN_TEXT, raisedRecord } from "./concern-fixtures.js";
import { rec, script, task } from "./helpers.js";
import { shippedFlows } from "./shipped-flows.js";

const RISK = { kind: "risk", text: CONCERN_TEXT } as const;

function reviewRec(
  seq: number,
  slug: string,
  patch: Partial<StepRecord> = {},
  verdict: "approve" | "changes" | "reject" = "approve",
  extra: Record<string, unknown> = {},
): StepRecord {
  return rec(seq, {
    slug,
    step: "review",
    round: 1,
    revision: 0,
    outcome: {
      ending: { ending: "integrate" },
      summary: `review ${verdict}`,
      verdict,
      ...(verdict === "changes" ? { findings: ["fix it"] } : {}),
      concerns: [],
      forward: [],
      ...extra,
    } as never,
    ...patch,
  });
}

function adjRec(
  seq: number,
  slug: string,
  patch: Partial<StepRecord> = {},
): StepRecord {
  return rec(seq, {
    slug,
    step: "adjudicate",
    round: 1,
    revision: 0,
    outcome: {
      ending: { ending: "integrate" },
      summary: "adjudicated",
      verdict: "approve",
      concerns: [],
      forward: [],
    } as never,
    ...patch,
  });
}

function judgeIds(
  records: readonly StepRecord[],
  tasks: readonly TaskFile[],
  flows: Readonly<Record<string, FlowDefinition>> = shippedFlows(),
): string[] {
  return concernsToJudge(records, new Set(), tasks, flows).map((c) => c.id);
}

function withAdjFlow(): FlowDefinition {
  return {
    steps: [
      { id: "implement", prompt: "implementer", alias: "implementer" },
      {
        id: "review",
        prompt: "reviewer",
        alias: "reviewer",
        review: true,
        changeRequests: 2,
      },
      {
        id: "adjudicate",
        prompt: "adjudicator",
        alias: "reviewer",
        adjudicate: "all",
      },
    ],
  };
}

function validateFlow(): FlowDefinition {
  const rStep = (id: string) => ({
    id,
    prompt: "reviewer",
    alias: "reviewer",
    review: true,
    changeRequests: 2,
  });
  return {
    steps: [
      { id: "implement", prompt: "implementer", alias: "implementer" },
      rStep("review1"),
      rStep("review2"),
      {
        id: "adjudicate",
        prompt: "adjudicator",
        alias: "reviewer",
        adjudicate: "all",
        iterateAuthor: false,
      },
    ],
  };
}

describe("reviewer-first PM concern gating", () => {
  it("holds an implementer or QA concern until review answers, then offers it", () => {
    const tasks = [task("alpha")];
    const implRaise = raisedRecord(1, "alpha", RISK);
    expect(judgeIds([implRaise], tasks)).toEqual([]);

    const qaRaise = rec(2, {
      slug: "alpha",
      step: "qa",
      outcome: {
        ending: { ending: "integrate" },
        summary: "qa note",
        concerns: [RISK],
        forward: [],
        qa: { verdict: "accept", findings: [], evidence: "checked" },
      } as never,
    });
    expect(judgeIds([qaRaise], tasks)).toEqual([]);
    expect(judgeIds([implRaise, qaRaise], tasks)).toEqual([]);

    // Answering the review releases both.
    const approved = reviewRec(3, "alpha");
    expect(judgeIds([implRaise, qaRaise, approved], tasks)).toEqual([
      CONCERN_ID,
    ]);

    // A changes verdict also counts as an answer.
    const changes = reviewRec(3, "alpha", {}, "changes");
    expect(judgeIds([implRaise, changes], tasks)).toEqual([CONCERN_ID]);
  });

  it("holds back concerns while review is running, failed, or truncated", () => {
    const tasks = [task("alpha")];
    const raise = raisedRecord(1, "alpha", RISK);

    expect(
      judgeIds([raise, reviewRec(2, "alpha", { endedAt: undefined })], tasks),
    ).toEqual([]);
    expect(
      judgeIds([raise, reviewRec(2, "alpha", { outcome: undefined })], tasks),
    ).toEqual([]);
    expect(
      judgeIds(
        [
          raise,
          reviewRec(2, "alpha", {
            stop: { kind: "truncated", cause: "max-tokens" },
          }),
        ],
        tasks,
      ),
    ).toEqual([]);
  });

  it("never offers a concern that review dismissed as immaterial", () => {
    const tasks = [task("alpha")];
    const raise = raisedRecord(1, "alpha", RISK);
    const dismissed = reviewRec(2, "alpha", {}, "approve", {
      concerns: [{ ...RISK, dismiss: "immaterial" }],
    });
    expect(judgeIds([raise, dismissed], tasks)).toEqual([]);
  });

  it("waits for a review after the raise round, not an earlier round's review", () => {
    const tasks = [task("alpha")];
    const records = [
      rec(1, {
        slug: "alpha",
        step: "implement",
        round: 1,
        outcome: {
          ending: { ending: "integrate" },
          summary: "clean r1",
          concerns: [],
          forward: [],
        } as never,
      }),
      reviewRec(2, "alpha", { round: 1 }, "changes"),
      rec(3, {
        slug: "alpha",
        step: "implement",
        round: 2,
        outcome: {
          ending: { ending: "integrate" },
          summary: "r2 raises risk",
          concerns: [RISK],
          forward: [],
        } as never,
      }),
    ];
    expect(judgeIds(records, tasks)).toEqual([]);
    expect(
      judgeIds([...records, reviewRec(4, "alpha", { round: 2 })], tasks),
    ).toEqual([CONCERN_ID]);
  });

  it("offers a concern raised by the reviewer itself immediately", () => {
    const tasks = [task("alpha")];
    const reviewerRaise = reviewRec(1, "alpha", {}, "approve", {
      concerns: [RISK],
    });
    expect(judgeIds([reviewerRaise], tasks)).toEqual([CONCERN_ID]);
  });

  it("holds a review-raised changes concern until the routed adjudicator answers", () => {
    const tasks = [task("alpha", { flow: "with-adj" })];
    const flows: Record<string, FlowDefinition> = {
      "with-adj": withAdjFlow(),
    };
    const changesRaise = reviewRec(2, "alpha", {}, "changes", {
      concerns: [RISK],
    });
    expect(judgeIds([changesRaise], tasks, flows)).toEqual([]);
    expect(judgeIds([changesRaise, adjRec(3, "alpha")], tasks, flows)).toEqual([
      CONCERN_ID,
    ]);
  });

  it("offers a review-raised concern at once when approve skips the adjudicator", () => {
    const tasks = [task("alpha", { flow: "with-adj" })];
    const flows: Record<string, FlowDefinition> = {
      "with-adj": withAdjFlow(),
    };
    const approveRaise = reviewRec(2, "alpha", {}, "approve", {
      concerns: [RISK],
    });
    expect(judgeIds([approveRaise], tasks, flows)).toEqual([CONCERN_ID]);
  });

  it("enforces revision matching while releasing concerns from an earlier parked revision", () => {
    const tasks = [task("alpha", { revision: 1 })];
    const implAt = (revision: number) =>
      rec(1, {
        slug: "alpha",
        revision,
        outcome: {
          ending: { ending: "integrate" },
          summary: `rev ${revision} risk`,
          concerns: [RISK],
          forward: [],
        } as never,
      });
    const rev1Raise = implAt(1);
    expect(
      judgeIds([rev1Raise, reviewRec(2, "alpha", { revision: 0 })], tasks),
    ).toEqual([]);
    expect(
      judgeIds([rev1Raise, reviewRec(2, "alpha", { revision: 1 })], tasks),
    ).toEqual([CONCERN_ID]);
    const rev0Park = script(2, { slug: "alpha", step: "park", revision: 0 });
    expect(judgeIds([implAt(0), rev0Park], tasks)).toEqual([CONCERN_ID]);
  });

  it("releases concerns once the task ends", () => {
    const tasks = [task("alpha")];
    const raise = raisedRecord(1, "alpha", RISK);
    for (const endStep of ["merge", "finish", "park", "cancel"]) {
      const end = script(2, { slug: "alpha", step: endStep, ok: true });
      expect(judgeIds([raise, end], tasks)).toEqual([CONCERN_ID]);
    }
    const blocked = rec(1, {
      slug: "alpha",
      outcome: {
        ending: { ending: "no-commit", why: "blocked", note: "missing prereq" },
        summary: "blocked",
        concerns: [RISK],
        forward: [],
      } as never,
    });
    // A blocked proposal waits for the reviewer before the task ends.
    expect(judgeIds([blocked], tasks)).toEqual([]);
  });

  it("offers moot and gating concerns at once", () => {
    const tasks = [task("alpha")];
    const moot = rec(1, {
      slug: "alpha",
      outcome: {
        ending: { ending: "no-commit", why: "moot", note: "superseded" },
        summary: "moot",
        concerns: [RISK],
        forward: [],
      } as never,
    });
    expect(judgeIds([moot], tasks)).toEqual([CONCERN_ID]);

    const normalRaise = raisedRecord(1, "alpha", RISK);
    expect(judgeIds([normalRaise], tasks)).toEqual([]);

    const gating = { concernSeq: 1, repairSlug: "repair-1", gating: true };
    // Same concern stamped gating goes at once even before review answers.
    const gatingOnUnreviewed = rec(1, {
      slug: "alpha",
      cicdEscalation: gating,
      outcome: {
        ending: { ending: "integrate" },
        summary: "gating red",
        concerns: [RISK],
        forward: [],
      } as never,
    });
    expect(judgeIds([gatingOnUnreviewed], tasks)).toEqual([CONCERN_ID]);

    const gatingEscalation = script(2, {
      slug: undefined,
      step: "cicd-escalation",
      cicdEscalation: gating,
      outcome: {
        status: "done",
        summary: "gating red",
        concerns: [RISK],
        forward: [],
      },
    });
    expect(judgeIds([normalRaise, gatingEscalation], tasks)).toEqual([
      CONCERN_ID,
    ]);
  });

  it("offers concerns at once in flows without a filtering step", () => {
    const raise = raisedRecord(1, "alpha", RISK);
    const justImpl = [task("alpha", { flow: "just-implement" })];
    expect(judgeIds([raise], justImpl)).toEqual([CONCERN_ID]);
    const customFlows: Record<string, FlowDefinition> = {
      "fact-find": {
        steps: [
          { id: "implement", prompt: "implementer", alias: "researcher" },
        ],
      },
    };
    const factFind = [task("alpha", { flow: "fact-find" })];
    expect(judgeIds([raise], factFind, customFlows)).toEqual([CONCERN_ID]);
  });

  it("waits for the last review step in a multi-review flow", () => {
    const rStep = (id: string) => ({
      id,
      prompt: "reviewer",
      alias: "reviewer",
      review: true,
    });
    const flows: Record<string, FlowDefinition> = {
      "two-reviews": {
        steps: [
          { id: "implement", prompt: "implementer", alias: "implementer" },
          rStep("review1"),
          rStep("review2"),
        ],
      },
    };
    const tasks = [task("alpha", { flow: "two-reviews" })];
    const raise = raisedRecord(1, "alpha", RISK);
    const r1 = reviewRec(2, "alpha", { step: "review1" });
    const r2 = reviewRec(3, "alpha", { step: "review2" });
    expect(judgeIds([raise, r1], tasks, flows)).toEqual([]);
    expect(judgeIds([raise, r1, r2], tasks, flows)).toEqual([CONCERN_ID]);
  });

  it("waits for an adjudicator only when the task is routed to it", () => {
    const flows: Record<string, FlowDefinition> = {
      "with-adj": withAdjFlow(),
    };
    const tasks = [task("alpha", { flow: "with-adj" })];
    const raise = raisedRecord(1, "alpha", RISK);

    // Approve skips the adjudicator -> offered right after review.
    const approved = reviewRec(2, "alpha", {}, "approve");
    expect(judgeIds([raise, approved], tasks, flows)).toEqual([CONCERN_ID]);

    // Changes routes to the adjudicator -> waits until adjudicate answers.
    const changes = reviewRec(2, "alpha", {}, "changes");
    expect(judgeIds([raise, changes], tasks, flows)).toEqual([]);
    expect(
      judgeIds([raise, changes, adjRec(3, "alpha")], tasks, flows),
    ).toEqual([CONCERN_ID]);
  });

  it("handles validate-review flows with conditional adjudication", () => {
    const flows: Record<string, FlowDefinition> = {
      validate: validateFlow(),
    };
    const tasks = [task("alpha", { flow: "validate" })];
    const raise = raisedRecord(1, "alpha", RISK);
    const r1WithFinding = reviewRec(
      2,
      "alpha",
      { step: "review1" },
      "changes",
      { findings: ["check edge case"] },
    );
    const r1Clean = reviewRec(2, "alpha", { step: "review1" }, "approve");
    const r2Clean = reviewRec(3, "alpha", { step: "review2" }, "approve");

    // Neither review reported findings -> skips adjudicate after review2.
    expect(judgeIds([raise, r1Clean], tasks, flows)).toEqual([]);
    expect(judgeIds([raise, r1Clean, r2Clean], tasks, flows)).toEqual([
      CONCERN_ID,
    ]);

    // review1 reported findings -> waits for review2 and then adjudicate.
    expect(judgeIds([raise, r1WithFinding], tasks, flows)).toEqual([]);
    expect(judgeIds([raise, r1WithFinding, r2Clean], tasks, flows)).toEqual([]);
    expect(
      judgeIds(
        [raise, r1WithFinding, r2Clean, adjRec(4, "alpha")],
        tasks,
        flows,
      ),
    ).toEqual([CONCERN_ID]);
  });

  it("gates reviewer-raised concerns through later validate-review steps", () => {
    const tasks = [task("alpha", { flow: "validate" })];
    const flows: Record<string, FlowDefinition> = {
      validate: validateFlow(),
    };

    // review1 approve raise still waits for review2 to answer.
    const r1ApproveRaise = reviewRec(
      2,
      "alpha",
      { step: "review1" },
      "approve",
      { concerns: [RISK] },
    );
    const r2Approve = reviewRec(3, "alpha", { step: "review2" }, "approve");
    expect(judgeIds([r1ApproveRaise], tasks, flows)).toEqual([]);
    expect(judgeIds([r1ApproveRaise, r2Approve], tasks, flows)).toEqual([
      CONCERN_ID,
    ]);

    // review2 changes raise routes to adjudicate and waits for it.
    const r2ChangesRaise = reviewRec(
      3,
      "alpha",
      { step: "review2" },
      "changes",
      { concerns: [RISK] },
    );
    expect(judgeIds([r2ChangesRaise], tasks, flows)).toEqual([]);
    expect(
      judgeIds([r2ChangesRaise, adjRec(4, "alpha")], tasks, flows),
    ).toEqual([CONCERN_ID]);
  });

  it("offers a deduplicated concern as soon as any raising task clears its filter", () => {
    const tasks = [task("alpha"), task("beta")];
    const alphaRaise = raisedRecord(1, "alpha", RISK);
    const betaRaise = raisedRecord(2, "beta", RISK);
    expect(judgeIds([alphaRaise, betaRaise], tasks)).toEqual([]);
    expect(
      judgeIds([alphaRaise, betaRaise, reviewRec(3, "beta")], tasks),
    ).toEqual([CONCERN_ID]);
  });
});
