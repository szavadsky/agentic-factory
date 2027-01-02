import { describe, expect, it } from "bun:test";
import { collectSince } from "../../src/kernel/since.js";
import type { State, StepRecord } from "../../src/kernel/types.js";
import { rec } from "./helpers.js";

const state: State = {
  goal: "active",
  iteration: 1,
  terminal: false,
  interrupted: false,
  tasks: {},
  epics: {},
};

function report(records: StepRecord[], roleByStep?: Record<string, string>) {
  return collectSince({
    goal: "demo",
    since: "1",
    bound: { kind: "seq", seq: 1 },
    tasks: [],
    records,
    state,
    ...(roleByStep === undefined ? {} : { roleByStep }),
  });
}

function reworkRecords(steps: {
  implement: string;
  qa: string;
  review: string;
}): StepRecord[] {
  return [
    rec(3, {
      slug: "alpha",
      step: steps.qa,
      launchKind: "qa-finding",
      outcome: {
        ending: { ending: "integrate" },
        summary: "two findings",
        concerns: [],
        forward: [],
        qa: { verdict: "changes", findings: ["first", "second"] },
      } as StepRecord["outcome"],
    }),
    rec(4, {
      slug: "alpha",
      step: steps.review,
      outcome: {
        ending: { ending: "integrate" },
        summary: "changes",
        concerns: [],
        forward: [],
        verdict: "changes",
      } as StepRecord["outcome"],
    }),
    rec(5, {
      slug: "alpha",
      step: steps.implement,
      round: 2,
      outcome: {
        ending: { ending: "integrate" },
        summary: "fixed",
        concerns: [],
        forward: [],
      },
    }),
  ];
}

describe("since renamed flow roles", () => {
  it("counts renamed flow steps by role like the shipped ids", () => {
    const shipped = report(
      reworkRecords({
        implement: "implement",
        qa: "qa",
        review: "review",
      }),
    );
    const renamed = report(
      reworkRecords({
        implement: "author",
        qa: "acceptance",
        review: "critique",
      }),
      {
        author: "implementer",
        acceptance: "qa",
        critique: "reviewer",
      },
    );

    expect(renamed.rework.implementRounds).toHaveLength(1);
    expect(renamed.rework.implementRounds[0]).toMatchObject({
      slug: "alpha",
      round: 2,
      cause: "acceptance 00003: 2 finding(s)",
    });
    expect(renamed.rework.implementRounds[0]?.prior?.seq).toBe(3);
    expect(renamed.rework.qaRelaunches).toHaveLength(1);
    expect(renamed.rework.qaRelaunches[0]).toMatchObject({
      slug: "alpha",
      findings: 2,
      firstFinding: "first",
    });
    expect(
      renamed.rework.implementRounds.map((row) => [
        row.slug,
        row.round,
        row.prior?.seq,
      ]),
    ).toEqual(
      shipped.rework.implementRounds.map((row) => [
        row.slug,
        row.round,
        row.prior?.seq,
      ]),
    );
    expect(
      renamed.rework.qaRelaunches.map((row) => [
        row.slug,
        row.findings,
        row.firstFinding,
      ]),
    ).toEqual(
      shipped.rework.qaRelaunches.map((row) => [
        row.slug,
        row.findings,
        row.firstFinding,
      ]),
    );
  });

  it("ranks a renamed review above a later non-finding QA turn", () => {
    const ranked = report(
      [
        rec(1, {
          slug: "alpha",
          step: "critique",
          outcome: {
            ending: { ending: "integrate" },
            summary: "needs work",
            concerns: [],
            forward: [],
            verdict: "changes",
          } as StepRecord["outcome"],
        }),
        rec(2, {
          slug: "alpha",
          step: "acceptance",
          outcome: {
            ending: { ending: "integrate" },
            summary: "accepted",
            concerns: [],
            forward: [],
            qa: { verdict: "accept", findings: [] },
          } as StepRecord["outcome"],
        }),
        rec(3, {
          slug: "alpha",
          step: "author",
          round: 2,
          outcome: {
            ending: { ending: "integrate" },
            summary: "fixed",
            concerns: [],
            forward: [],
          },
        }),
      ],
      {
        author: "implementer",
        acceptance: "qa",
        critique: "reviewer",
      },
    );

    expect(ranked.rework.implementRounds).toHaveLength(1);
    expect(ranked.rework.implementRounds[0]).toMatchObject({
      slug: "alpha",
      round: 2,
      cause: "critique 00001: verdict changes",
    });
    expect(ranked.rework.implementRounds[0]?.prior?.seq).toBe(1);
    expect(ranked.rework.implementRounds[0]?.prior?.verdict).toBe("changes");
  });
});
