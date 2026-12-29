import { describe, expect, it } from "bun:test";
import { recordedConcernId } from "../../src/core/concerns.js";
import { deriveConcerns } from "../../src/kernel/concern-dispositions.js";
import { DEFAULT_FLOWS } from "../../src/kernel/derive-task.js";
import { promptVars } from "../../src/kernel/flow-context-vars.js";
import type { StepRecord } from "../../src/kernel/types.js";
import { promptVarsRuntime, rec, task } from "./helpers.js";
import { outcome } from "./test-env.js";

const DISPUTED_TEXT = "retry window drops head names";
const REASON = "the retry window is bounded by maxHeadNames in config";
const DISPUTED = {
  kind: "risk",
  text: DISPUTED_TEXT,
  evidence: "src/retry.ts:10",
};
const OTHER = {
  kind: "uncertainty",
  text: "cache eviction threshold is unclear",
  evidence: "src/cache.ts:4",
};
const DISPUTED_ID = recordedConcernId(DISPUTED);

function implementRecord(seq: number, round: number): StepRecord {
  return rec(seq, {
    slug: "alpha",
    step: "implement",
    round,
    edits: { files: 1, added: 4, removed: 0 },
    outcome: outcome({
      ending: { ending: "integrate" },
      summary: "implemented",
    }),
  });
}

function reviewChanges(seq: number): StepRecord {
  return rec(seq, {
    slug: "alpha",
    step: "review",
    round: 1,
    outcome: outcome({
      ending: { ending: "integrate" },
      summary: "needs one test",
      verdict: "changes",
      findings: ["src/retry.ts:10 needs a test"],
      concerns: [DISPUTED, OTHER],
    }),
  });
}

function approvingReview(seq: number, round: number): StepRecord {
  return rec(seq, {
    slug: "alpha",
    step: "review",
    round,
    outcome: outcome({
      ending: { ending: "integrate" },
      summary: "the reply holds",
      verdict: "approve",
      concerns: [{ ...DISPUTED, dismiss: "immaterial" }],
    }),
  });
}

/** Review round 1, then the answering turn recorded two rounds later. */
function shiftedRecords(next?: StepRecord): StepRecord[] {
  const records = [
    implementRecord(1, 1),
    reviewChanges(2),
    rec(3, {
      slug: "alpha",
      step: "implement",
      round: 3,
      edits: { files: 0, added: 0, removed: 0 },
      outcome: outcome({
        ending: { ending: "integrate" },
        summary: "replied without a change",
        replies: [{ finding: 2, reply: REASON }],
      }),
    }),
  ];
  if (next) records.push(next);
  return records;
}

/** Review round 1, a QA verdict, then a turn answering QA in round 3. */
function qaInterveningRecords(next?: StepRecord): StepRecord[] {
  const records = [
    implementRecord(1, 1),
    reviewChanges(2),
    rec(3, {
      slug: "alpha",
      step: "qa",
      round: 2,
      outcome: outcome({
        ending: { ending: "integrate" },
        summary: "qa needs a test",
        qa: { verdict: "changes", findings: ["src/qa.ts:20 needs a test"] },
      }),
    }),
    rec(4, {
      slug: "alpha",
      step: "implement",
      round: 3,
      edits: { files: 1, added: 3, removed: 0 },
      outcome: outcome({
        ending: { ending: "integrate" },
        summary: "added the qa test",
        replies: [{ finding: 2, reply: "added the qa assert" }],
      }),
    }),
  ];
  if (next) records.push(next);
  return records;
}

describe("review pushback answering-turn round shift", () => {
  it("retires the disputed concern when the answering turn sits outside review.round + 1", () => {
    const records = shiftedRecords(approvingReview(4, 3));
    expect(deriveConcerns(records).dispositions.get(DISPUTED_ID)).toMatchObject(
      {
        kind: "dismissed",
        seq: 4,
        reason: REASON,
      },
    );
  });

  it("does not bind a QA answer after an intervening QA verdict to the earlier review", () => {
    const records = qaInterveningRecords(approvingReview(5, 3));
    expect(deriveConcerns(records).dispositions.get(DISPUTED_ID)).toMatchObject(
      {
        kind: "dismissed",
        reason: "immaterial",
      },
    );
  });

  it("keeps the annotated reply when the answering turn round shifts past review.round + 1", () => {
    const flow = DEFAULT_FLOWS["implement-review"]!;
    const reviewVars = promptVars(
      promptVarsRuntime(),
      task("alpha", { scope: ["task.txt"] }),
      "/wt/alpha",
      shiftedRecords(),
      3,
      flow,
      undefined,
      "review",
    );
    expect(reviewVars.fix_dispositions).toContain(
      `- finding 2 (concern [risk] ${DISPUTED_TEXT} (src/retry.ts:10)): ${REASON}`,
    );
  });

  it("does not annotate a QA answer with the earlier review concern after a QA verdict intervenes", () => {
    const flow = DEFAULT_FLOWS["implement-review"]!;
    const reviewVars = promptVars(
      promptVarsRuntime(),
      task("alpha", { scope: ["task.txt"] }),
      "/wt/alpha",
      qaInterveningRecords(),
      3,
      flow,
      undefined,
      "review",
    );
    expect(reviewVars.fix_dispositions).not.toContain(DISPUTED_TEXT);
    expect(reviewVars.fix_dispositions).not.toMatch(/finding 2 \(concern/);
  });

  it("retires the disputed concern when another task's verdict intervenes before the shifted answer", () => {
    const records = [
      implementRecord(1, 1),
      reviewChanges(2),
      rec(3, {
        slug: "beta",
        step: "review",
        round: 1,
        outcome: outcome({
          ending: { ending: "integrate" },
          summary: "beta approved",
          verdict: "approve",
        }),
      }),
      rec(4, {
        slug: "alpha",
        step: "implement",
        round: 3,
        edits: { files: 0, added: 0, removed: 0 },
        outcome: outcome({
          ending: { ending: "integrate" },
          summary: "replied without a change",
          replies: [{ finding: 2, reply: REASON }],
        }),
      }),
      approvingReview(5, 3),
    ];
    expect(deriveConcerns(records).dispositions.get(DISPUTED_ID)).toMatchObject(
      {
        kind: "dismissed",
        seq: 5,
        reason: REASON,
      },
    );
  });
});
