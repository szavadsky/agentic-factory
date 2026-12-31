import { describe, expect, it } from "bun:test";
import { recordedConcernId } from "../../src/core/concerns.js";
import {
  deriveConcerns,
  undisposedConcerns,
} from "../../src/kernel/concern-dispositions.js";
import { promptVars } from "../../src/kernel/flow-context-vars.js";
import { concernsToJudge } from "../../src/kernel/pm/holds.js";
import type { FlowDefinition, StepRecord } from "../../src/kernel/types.js";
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

const renamedFlow: FlowDefinition = {
  steps: [
    { id: "author", prompt: "implementer", alias: "implementer" },
    { id: "verify", prompt: "qa", alias: "qa", qa: true },
    { id: "audit", prompt: "reviewer", alias: "reviewer", review: true },
    {
      id: "judge",
      prompt: "adjudicator",
      alias: "reviewer",
      adjudicate: "all",
    },
  ],
};
const flows = { custom: renamedFlow };
const taskFile = task("alpha", { flow: "custom", scope: ["task.txt"] });

function renamedRecords(
  extra: StepRecord[] = [],
  authorRound = 2,
): StepRecord[] {
  return [
    rec(1, {
      slug: "alpha",
      step: "author",
      round: 1,
      edits: { files: 1, added: 4, removed: 0 },
      outcome: outcome({
        ending: { ending: "integrate" },
        summary: "implemented",
      }),
    }),
    rec(2, {
      slug: "alpha",
      step: "audit",
      round: 1,
      outcome: outcome({
        ending: { ending: "integrate" },
        summary: "needs one test",
        verdict: "changes",
        findings: ["src/retry.ts:10 needs a test"],
        concerns: [DISPUTED, OTHER],
      }),
    }),
    ...extra,
    rec(10, {
      slug: "alpha",
      step: "author",
      round: authorRound,
      edits: { files: 0, added: 0, removed: 0 },
      outcome: outcome({
        ending: { ending: "integrate" },
        summary: "replied without a change",
        replies: [{ finding: 2, reply: REASON }],
      }),
    }),
  ];
}

function auditApprove(seq: number, round: number): StepRecord {
  return rec(seq, {
    slug: "alpha",
    step: "audit",
    round,
    outcome: outcome({
      ending: { ending: "integrate" },
      summary: "the reply holds",
      verdict: "approve",
      concerns: [{ ...DISPUTED, dismiss: "immaterial" }],
    }),
  });
}

describe("renamed flow steps parity", () => {
  it("matches the renamed author turn in both prompt and concern history", () => {
    const records = renamedRecords();
    const reviewVars = promptVars(
      promptVarsRuntime(),
      taskFile,
      "/wt/alpha",
      records,
      2,
      renamedFlow,
      undefined,
      "audit",
    );
    expect(reviewVars.fix_dispositions).toContain(
      `- finding 2 (concern [risk] ${DISPUTED_TEXT} (src/retry.ts:10)): ${REASON}`,
    );
    const withApproval = [...records, auditApprove(11, 2)];
    expect(
      deriveConcerns(withApproval, {
        tasks: [taskFile],
        flows,
      }).dispositions.get(DISPUTED_ID),
    ).toMatchObject({ kind: "dismissed", seq: 11, reason: REASON });
    expect(
      undisposedConcerns(withApproval, [taskFile], [], flows).map((c) => c.id),
    ).toEqual([OTHER_ID]);
  });

  it("stops at a verdictless renamed QA or adjudicator step in both prompt and concern history", () => {
    for (const step of ["verify", "judge"] as const) {
      const records = renamedRecords(
        [
          rec(3, {
            slug: "alpha",
            step,
            round: 2,
            outcome: outcome({
              ending: { ending: "integrate" },
              summary: `${step} note without verdict`,
              replies: [{ finding: 2, reply: `${step} note` }],
            }),
          }),
        ],
        3,
      );
      const reviewVars = promptVars(
        promptVarsRuntime(),
        taskFile,
        "/wt/alpha",
        records,
        3,
        renamedFlow,
        undefined,
        "audit",
      );
      expect(reviewVars.fix_dispositions).not.toContain(DISPUTED_TEXT);
      expect(reviewVars.fix_dispositions).not.toContain(`${step} note`);
      expect(
        deriveConcerns([...records, auditApprove(11, 3)], {
          tasks: [taskFile],
          flows,
        }).dispositions.get(DISPUTED_ID),
      ).toMatchObject({ kind: "dismissed", seq: 11, reason: "immaterial" });
    }
  });

  it("treats a productive step named review as the answering turn when the flow says so", () => {
    const swappedFlow: FlowDefinition = {
      steps: [
        { id: "review", prompt: "implementer", alias: "implementer" },
        { id: "audit", prompt: "reviewer", alias: "reviewer", review: true },
      ],
    };
    const swappedTask = task("alpha", { flow: "swapped", scope: ["task.txt"] });
    const records: StepRecord[] = [
      rec(1, {
        slug: "alpha",
        step: "review",
        round: 1,
        edits: { files: 1, added: 4, removed: 0 },
        outcome: outcome({
          ending: { ending: "integrate" },
          summary: "implemented",
        }),
      }),
      rec(2, {
        slug: "alpha",
        step: "audit",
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
        step: "review",
        round: 2,
        edits: { files: 0, added: 0, removed: 0 },
        outcome: outcome({
          ending: { ending: "integrate" },
          summary: "replied without a change",
          replies: [{ finding: 2, reply: REASON }],
        }),
      }),
    ];
    const reviewVars = promptVars(
      promptVarsRuntime(),
      swappedTask,
      "/wt/alpha",
      records,
      2,
      swappedFlow,
      undefined,
      "audit",
    );
    expect(reviewVars.fix_dispositions).toContain(
      `- finding 2 (concern [risk] ${DISPUTED_TEXT} (src/retry.ts:10)): ${REASON}`,
    );
    const withApproval = [...records, auditApprove(4, 2)];
    const swappedFlows = { swapped: swappedFlow };
    const derived = deriveConcerns(withApproval, {
      tasks: [swappedTask],
      flows: swappedFlows,
    });
    expect(derived.dispositions.get(DISPUTED_ID)).toMatchObject({
      kind: "dismissed",
      seq: 4,
      reason: REASON,
    });
    expect(
      concernsToJudge(withApproval, new Set(), [swappedTask], swappedFlows).map(
        (c) => c.id,
      ),
    ).toEqual([OTHER_ID]);
  });

  it("uses flow step roles for verdictless permanent dismissals", () => {
    const swappedFlow: FlowDefinition = {
      steps: [
        { id: "review", prompt: "implementer", alias: "implementer" },
        { id: "audit", prompt: "reviewer", alias: "reviewer", review: true },
      ],
    };
    const swappedTask = task("alpha", { flow: "swapped", scope: ["task.txt"] });
    const records: StepRecord[] = [
      rec(1, {
        slug: "alpha",
        step: "review",
        round: 1,
        outcome: outcome({
          ending: { ending: "integrate" },
          summary: "author note",
          concerns: [{ ...DISPUTED, dismiss: "immaterial" }],
        }),
      }),
      rec(2, {
        slug: "alpha",
        step: "audit",
        round: 1,
        outcome: outcome({
          ending: { ending: "integrate" },
          summary: "audit dismissed",
          concerns: [{ ...OTHER, dismiss: "immaterial" }],
        }),
      }),
    ];
    const { dispositions } = deriveConcerns(records, {
      tasks: [swappedTask],
      flows: { swapped: swappedFlow },
    });
    expect(dispositions.get(DISPUTED_ID)).toBeUndefined();
    expect(dispositions.get(OTHER_ID)).toMatchObject({
      kind: "dismissed",
      seq: 2,
      reason: "immaterial",
    });
  });
});
