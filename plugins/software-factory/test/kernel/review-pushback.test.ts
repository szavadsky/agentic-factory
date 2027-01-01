import { describe, expect, it } from "bun:test";
import { recordedConcernId } from "../../src/core/concerns.js";
import {
  deriveConcerns,
  undisposedConcerns,
} from "../../src/kernel/concern-dispositions.js";
import { shippedFlow } from "./shipped-flows.js";
import { promptVars } from "../../src/kernel/flow-context-vars.js";
import {
  formatFixDispositions,
  formatReviewFindings,
} from "../../src/kernel/record.js";
import type { StepRecord } from "../../src/kernel/types.js";
import { promptVarsRuntime, rec, task } from "./helpers.js";
import { outcome } from "./test-env.js";

const DISPUTED_TEXT = "retry window drops head names";
const OTHER_TEXT = "cache eviction threshold is unclear";
const REASON = "the retry window is bounded by maxHeadNames in config";
const DISPUTED = {
  kind: "risk",
  text: DISPUTED_TEXT,
  evidence: "src/retry.ts:10",
};
const OTHER = {
  kind: "uncertainty",
  text: OTHER_TEXT,
  evidence: "src/cache.ts:4",
};
const DISPUTED_ID = recordedConcernId(DISPUTED);
const OTHER_ID = recordedConcernId(OTHER);

/** Review round 1 raising two concerns, then a reply-only fix disputing the first by its number. */
function pushbackRecords(next?: StepRecord): StepRecord[] {
  const records = [
    rec(1, {
      slug: "alpha",
      step: "implement",
      round: 1,
      edits: { files: 1, added: 4, removed: 0 },
      outcome: outcome({
        ending: { ending: "integrate" },
        summary: "implemented",
      }),
    }),
    rec(2, {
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
    }),
    rec(3, {
      slug: "alpha",
      step: "implement",
      round: 2,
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

function reviewResult(
  seq: number,
  verdict: "approve" | "changes" | "reject",
  concerns: object[] = [],
): StepRecord {
  return rec(seq, {
    slug: "alpha",
    step: "review",
    round: 2,
    outcome: outcome({
      summary: verdict === "approve" ? "the reply holds" : "still disagrees",
      verdict,
      ...(verdict === "changes" ? { findings: ["still wrong"] } : {}),
      concerns,
    }),
  });
}

describe("review pushback formatting", () => {
  it("numbers non-dismissed concerns after findings and names a disputed concern beside its reply", () => {
    const review = outcome({
      ending: { ending: "integrate" },
      summary: "needs one test",
      verdict: "changes",
      findings: ["src/retry.ts:10 needs a test"],
      concerns: [DISPUTED, { ...OTHER, dismiss: "immaterial" }],
    });
    const text = formatReviewFindings(review);
    expect(text).toContain("1. src/retry.ts:10 needs a test");
    expect(text).toContain(`2. [risk] ${DISPUTED_TEXT} (src/retry.ts:10)`);
    expect(text).not.toContain(OTHER_TEXT);
    const dispositions = formatFixDispositions(
      outcome({
        ending: { ending: "integrate" },
        summary: "replied",
        replies: [
          { finding: 1, reply: "test added" },
          { finding: 2, reply: REASON },
        ],
      }),
      review,
    );
    expect(dispositions).toContain("- finding 1: test added");
    expect(dispositions).toContain(
      `- finding 2 (concern [risk] ${DISPUTED_TEXT} (src/retry.ts:10)): ${REASON}`,
    );
  });
});

describe("review pushback dispositions", () => {
  it("retires only the disputed concern when the next review explicitly agrees, even on a reply-only fix", () => {
    const records = pushbackRecords(
      reviewResult(4, "approve", [{ ...DISPUTED, dismiss: "immaterial" }]),
    );
    const { dispositions } = deriveConcerns(records);
    expect(dispositions.get(DISPUTED_ID)).toMatchObject({
      kind: "dismissed",
      seq: 4,
      reason: REASON,
    });
    expect(dispositions.get(OTHER_ID)).toBeUndefined();
    expect(undisposedConcerns(records).map((concern) => concern.id)).toEqual([
      OTHER_ID,
    ]);
  });

  it("does not extend agreement to another concern dismissed in the same review", () => {
    const records = pushbackRecords(
      reviewResult(4, "approve", [{ ...OTHER, dismiss: "immaterial" }]),
    );
    const { dispositions } = deriveConcerns(records);
    expect(dispositions.get(DISPUTED_ID)).toBeUndefined();
    expect(dispositions.get(OTHER_ID)).toMatchObject({ kind: "dismissed" });
  });

  it("keeps the disputed concern open on silence, unrelated approval and disagreement", () => {
    const cases = [
      pushbackRecords(),
      pushbackRecords(reviewResult(4, "approve")),
      pushbackRecords(
        reviewResult(4, "approve", [
          {
            kind: "risk",
            text: "an unrelated concern",
            dismiss: "immaterial",
          },
        ]),
      ),
      pushbackRecords(reviewResult(4, "changes", [DISPUTED])),
    ];
    for (const records of cases) {
      expect(
        deriveConcerns(records).dispositions.get(DISPUTED_ID),
      ).toBeUndefined();
      expect(undisposedConcerns(records).map((concern) => concern.id)).toEqual(
        expect.arrayContaining([DISPUTED_ID, OTHER_ID]),
      );
    }
  });

  it("reopens a later fresh raise independently of the agreed dismissal", () => {
    const agreed = pushbackRecords(
      reviewResult(4, "approve", [{ ...DISPUTED, dismiss: "immaterial" }]),
    );
    const fresh = [
      ...agreed,
      rec(5, {
        slug: "alpha",
        step: "review",
        round: 3,
        outcome: outcome({
          ending: { ending: "integrate" },
          summary: "the window still drops names under load",
          verdict: "changes",
          findings: ["re-test the retry window under load"],
          concerns: [{ ...DISPUTED, evidence: "src/retry.ts:99" }],
        }),
      }),
    ];
    expect(deriveConcerns(fresh).dispositions.get(DISPUTED_ID)).toBeUndefined();
    const open = undisposedConcerns(fresh);
    expect(
      open.find((concern) => concern.id === DISPUTED_ID)?.occurrences,
    ).toBe(2);
    expect(open.map((concern) => concern.id)).toContain(OTHER_ID);
  });

  it("keeps the pushback tie, reason and fresh-raise independence when a QA round shifts the next review", () => {
    const records = [
      ...pushbackRecords(),
      rec(4, {
        slug: "alpha",
        step: "qa",
        round: 2,
        outcome: outcome({
          ending: { ending: "integrate" },
          summary: "qa needs a test",
          qa: { verdict: "changes", findings: ["src/qa.ts:20 needs a test"] },
        }),
      }),
      rec(5, {
        slug: "alpha",
        step: "implement",
        round: 3,
        edits: { files: 1, added: 3, removed: 0 },
        outcome: outcome({
          ending: { ending: "integrate" },
          summary: "added the qa test",
          replies: [{ finding: 1, reply: "added the qa test" }],
        }),
      }),
      rec(6, {
        slug: "alpha",
        step: "review",
        round: 3,
        outcome: outcome({
          ending: { ending: "integrate" },
          summary: "the reply holds",
          verdict: "approve",
          concerns: [{ ...DISPUTED, dismiss: "immaterial" }],
        }),
      }),
    ];
    expect(deriveConcerns(records).dispositions.get(DISPUTED_ID)).toMatchObject(
      {
        kind: "dismissed",
        seq: 6,
        reason: REASON,
      },
    );
    const fresh = [
      ...records,
      rec(7, {
        slug: "alpha",
        step: "review",
        round: 4,
        outcome: outcome({
          ending: { ending: "integrate" },
          summary: "the window still drops names under load",
          verdict: "changes",
          findings: ["re-test the retry window under load"],
          concerns: [{ ...DISPUTED, evidence: "src/retry.ts:99" }],
        }),
      }),
    ];
    expect(deriveConcerns(fresh).dispositions.get(DISPUTED_ID)).toBeUndefined();
    expect(undisposedConcerns(fresh).map((concern) => concern.id)).toEqual(
      expect.arrayContaining([DISPUTED_ID, OTHER_ID]),
    );
  });
});

describe("review pushback prompts", () => {
  it("shows the reply-only pushback tied to its disputed concern in the next review prompt", () => {
    const flow = shippedFlow("implement-review");
    const runtime = promptVarsRuntime();
    const records = pushbackRecords();
    const taskFile = task("alpha", { scope: ["task.txt"] });
    const reviewVars = promptVars(
      runtime,
      taskFile,
      "/wt/alpha",
      records,
      2,
      flow,
      undefined,
      "review",
    );
    expect(reviewVars.prior_findings).toContain(
      `2. [risk] ${DISPUTED_TEXT} (src/retry.ts:10)`,
    );
    expect(reviewVars.fix_dispositions).toContain(
      `- finding 2 (concern [risk] ${DISPUTED_TEXT} (src/retry.ts:10)): ${REASON}`,
    );
    const implementVars = promptVars(
      runtime,
      taskFile,
      "/wt/alpha",
      records,
      2,
      flow,
      undefined,
      "implement",
    );
    expect(implementVars.findings).toContain(`2. [risk] ${DISPUTED_TEXT}`);
  });

  it("keeps the pushback reply in the next review prompt after a same-round gate-fix turn", () => {
    const flow = shippedFlow("implement-review");
    const runtime = promptVarsRuntime();
    const records = pushbackRecords(
      rec(4, {
        slug: "alpha",
        step: "implement",
        round: 2,
        edits: { files: 1, added: 2, removed: 0 },
        outcome: outcome({
          ending: { ending: "integrate" },
          summary: "fixed typecheck",
        }),
      }),
    );
    const taskFile = task("alpha", { scope: ["task.txt"] });
    const reviewVars = promptVars(
      runtime,
      taskFile,
      "/wt/alpha",
      records,
      2,
      flow,
      undefined,
      "review",
    );
    expect(reviewVars.prior_findings).toContain(
      `2. [risk] ${DISPUTED_TEXT} (src/retry.ts:10)`,
    );
    expect(reviewVars.fix_dispositions).toContain(
      `- finding 2 (concern [risk] ${DISPUTED_TEXT} (src/retry.ts:10)): ${REASON}`,
    );
    expect(reviewVars.fix_dispositions).not.toContain("fixed typecheck");
  });

  it("ties the pushback reply to its concern in the review prompt after a QA round shift", () => {
    const flow = shippedFlow("implement-review");
    const runtime = promptVarsRuntime();
    const records = [
      ...pushbackRecords(),
      rec(4, {
        slug: "alpha",
        step: "qa",
        round: 2,
        outcome: outcome({
          ending: { ending: "integrate" },
          summary: "qa needs a test",
          qa: {
            verdict: "changes",
            findings: [
              "src/qa.ts:20 needs a test",
              "src/qa.ts:31 needs an assert",
            ],
          },
        }),
      }),
      rec(5, {
        slug: "alpha",
        step: "implement",
        round: 3,
        edits: { files: 1, added: 3, removed: 0 },
        outcome: outcome({
          ending: { ending: "integrate" },
          summary: "added the qa test",
          replies: [
            { finding: 1, reply: "added the qa test" },
            { finding: 2, reply: "added the qa assert" },
          ],
        }),
      }),
    ];
    const taskFile = task("alpha", { scope: ["task.txt"] });
    const reviewVars = promptVars(
      runtime,
      taskFile,
      "/wt/alpha",
      records,
      3,
      flow,
      undefined,
      "review",
    );
    expect(reviewVars.prior_findings).toContain(`2. [risk] ${DISPUTED_TEXT}`);
    expect(reviewVars.fix_dispositions).toContain(
      `finding 2 (concern [risk] ${DISPUTED_TEXT} (src/retry.ts:10)): ${REASON}`,
    );
    expect(reviewVars.fix_dispositions).not.toMatch(
      /retry window drops head names[^\n]*added the qa assert/,
    );
  });

  it("keeps QA finding replies out of prior QA concerns in the QA prompt", () => {
    const flow = shippedFlow("implement-review");
    const runtime = promptVarsRuntime();
    const records = [
      rec(1, {
        slug: "alpha",
        step: "implement",
        round: 1,
        edits: { files: 1, added: 4, removed: 0 },
        outcome: outcome({
          ending: { ending: "integrate" },
          summary: "implemented",
        }),
      }),
      rec(2, {
        slug: "alpha",
        step: "qa",
        round: 1,
        outcome: outcome({
          ending: { ending: "integrate" },
          summary: "qa sent back",
          concerns: [
            {
              kind: "uncertainty",
              text: "qa concern text",
              evidence: "src/x.ts:1",
            },
          ],
          qa: {
            verdict: "changes",
            findings: ["qa finding one"],
          },
        }),
      }),
      rec(3, {
        slug: "alpha",
        step: "implement",
        round: 2,
        edits: { files: 1, added: 3, removed: 0 },
        outcome: outcome({
          ending: { ending: "integrate" },
          summary: "fixed qa finding",
          replies: [{ finding: 1, reply: "fixed qa finding one" }],
        }),
      }),
    ];
    const taskFile = task("alpha", { scope: ["task.txt"] });
    const qaVars = promptVars(
      runtime,
      taskFile,
      "/wt/alpha",
      records,
      2,
      flow,
      undefined,
      "qa",
    );
    expect(qaVars.prior_findings).toContain("1. qa finding one");
    expect(qaVars.fix_dispositions).toContain(
      "- finding 1: fixed qa finding one",
    );
    expect(qaVars.fix_dispositions).not.toContain("qa concern text");
  });
});
