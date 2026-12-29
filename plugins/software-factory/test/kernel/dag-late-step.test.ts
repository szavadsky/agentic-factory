import { describe, expect, it } from "bun:test";
import { derive } from "../../src/kernel/derive.js";
import { next } from "../../src/kernel/next.js";
import type {
  FlowDefinition,
  Limits,
  StepRecord,
} from "../../src/kernel/types.js";
import { rec, script, task } from "./helpers.js";

function lateStepRecords(): {
  flows: Record<string, FlowDefinition>;
  limits: Limits;
  draft: (seq: number, round?: number) => StepRecord;
  final: (seq: number, round?: number) => StepRecord;
  check: (seq: number) => StepRecord;
  review: (
    seq: number,
    verdict: "approve" | "changes",
    round?: number,
  ) => StepRecord;
} {
  // `final` starts only after the reviewer accepts: a round-1 change request
  // ends that round before it runs, so a later round must still reach it.
  const flowDef: FlowDefinition = {
    dag: true,
    steps: [
      { id: "draft", prompt: "implementer", alias: "implementer", after: [] },
      {
        id: "critique",
        prompt: "reviewer",
        alias: "reviewer",
        review: true,
        changeRequests: 2,
        after: ["draft"],
      },
      {
        id: "final",
        prompt: "implementer",
        alias: "implementer",
        after: ["critique"],
      },
    ],
  };
  const limits: Limits = {
    flows: { late: flowDef },
    iterations: 1,
    planCheckRounds: 2,
  };
  const done = (seq: number, step: string, round = 1) =>
    rec(seq, {
      step,
      round,
      outcome: {
        ending: { ending: "integrate" },
        summary: "s",
        concerns: [],
        forward: [],
      },
    });
  return {
    flows: { late: flowDef },
    limits,
    draft: (seq, round) => done(seq, "draft", round),
    final: (seq, round) => done(seq, "final", round),
    check: (seq) => script(seq, { step: "checks", ok: true, checks: [] }),
    review: (seq, verdict, round = 1) =>
      rec(seq, {
        step: "critique",
        round,
        outcome: {
          ending: { ending: "integrate" },
          summary: "review",
          concerns: [],
          forward: [],
          verdict,
        },
      }),
  };
}

function lateStepAfterChangeRoundTest(): void {
  it("runs a step first reached after a change round once its dependency settles", () => {
    const { flows, limits, draft, final, check, review } = lateStepRecords();
    const changed = derive(
      [task("a", { flow: "late" })],
      [draft(1), check(2), review(3, "changes")],
      flows,
    );
    expect(changed.tasks.a!.round).toBe(2);
    expect(changed.tasks.a!.phase).toBe("draft");
    expect(next(changed, limits, new Set())).toEqual([
      { kind: "step", slug: "a", step: "draft", round: 2 },
    ]);
    const fixing = derive(
      [task("a", { flow: "late" })],
      [draft(1), check(2), review(3, "changes"), draft(4, 2), check(5)],
      flows,
    );
    // The reviewer has not settled this round, so the late step stays unrun.
    expect(fixing.tasks.a!.phase).toBe("critique");
    expect(next(fixing, limits, new Set())).toEqual([
      { kind: "step", slug: "a", step: "critique", round: 2 },
    ]);
    const unreached = derive(
      [task("a", { flow: "late" })],
      [
        draft(1),
        check(2),
        review(3, "changes"),
        draft(4, 2),
        check(5),
        review(6, "changes", 2),
      ],
      flows,
    );
    // A second change request spends the round on the replay again: the late
    // step's dependency never settled in it.
    expect(unreached.tasks.a!.round).toBe(3);
    expect(next(unreached, limits, new Set())).toEqual([
      { kind: "step", slug: "a", step: "draft", round: 3 },
    ]);
    const accepted = derive(
      [task("a", { flow: "late" })],
      [
        draft(1),
        check(2),
        review(3, "changes"),
        draft(4, 2),
        check(5),
        review(6, "approve", 2),
      ],
      flows,
    );
    expect(accepted.tasks.a!.phase).toBe("final");
    expect(next(accepted, limits, new Set())).toEqual([
      { kind: "step", slug: "a", step: "final", round: 2 },
    ]);
    const settled = derive(
      [task("a", { flow: "late" })],
      [
        draft(1),
        check(2),
        review(3, "changes"),
        draft(4, 2),
        check(5),
        review(6, "approve", 2),
        final(7, 2),
        check(8),
      ],
      flows,
    );
    expect(settled.tasks.a!.phase).toBe("merge");
    expect(next(settled, limits, new Set())).toEqual([
      { kind: "merge", slug: "a" },
    ]);
  });
}

function qaChangeRoundRecords(): {
  flows: Record<string, FlowDefinition>;
  limits: Limits;
  docs: (seq: number, round?: number) => StepRecord;
  draft: (seq: number, round?: number) => StepRecord;
  final: (seq: number, round?: number) => StepRecord;
  check: (seq: number) => StepRecord;
  qa: (
    seq: number,
    verdict: "accept" | "changes",
    round?: number,
  ) => StepRecord;
} {
  // `docs` ran in round 1 but feeds neither draft nor QA: the QA change
  // request replays draft only, and the round it buys reaches `final`.
  const flowDef: FlowDefinition = {
    dag: true,
    steps: [
      { id: "docs", prompt: "implementer", alias: "implementer", after: [] },
      { id: "draft", prompt: "implementer", alias: "implementer", after: [] },
      {
        id: "qa",
        prompt: "qa",
        alias: "qa",
        qa: true,
        changeRequests: 2,
        after: ["draft"],
      },
      {
        id: "final",
        prompt: "implementer",
        alias: "implementer",
        after: ["qa"],
      },
    ],
  };
  const limits: Limits = {
    flows: { "qa-late": flowDef },
    iterations: 1,
    planCheckRounds: 2,
  };
  const done = (seq: number, step: string, round = 1) =>
    rec(seq, {
      step,
      round,
      outcome: {
        ending: { ending: "integrate" },
        summary: "s",
        concerns: [],
        forward: [],
      },
    });
  return {
    flows: { "qa-late": flowDef },
    limits,
    docs: (seq, round) => done(seq, "docs", round),
    draft: (seq, round) => done(seq, "draft", round),
    final: (seq, round) => done(seq, "final", round),
    check: (seq) => script(seq, { step: "checks", ok: true, checks: [] }),
    qa: (seq, verdict, round = 1) =>
      rec(seq, {
        step: "qa",
        round,
        outcome: {
          ending: { ending: "integrate" },
          summary: "qa",
          concerns: [],
          forward: [],
          qa: {
            verdict,
            findings: verdict === "changes" ? ["task.txt:1 needs v2"] : [],
          },
        } as StepRecord["outcome"],
      }),
  };
}

function qaChangeRoundTest(): void {
  it("drives a QA-sourced change round through a DAG flow", () => {
    const { flows, limits, docs, draft, final, check, qa } =
      qaChangeRoundRecords();
    const changed = derive(
      [task("a", { flow: "qa-late" })],
      [docs(1), check(2), draft(3), check(4), qa(5, "changes")],
      flows,
    );
    // The QA request replays only draft: `docs` ran in round 1 outside the
    // request's upstream and stays settled.
    expect(changed.tasks.a!.round).toBe(2);
    expect(changed.tasks.a!.phase).toBe("draft");
    expect(next(changed, limits, new Set())).toEqual([
      { kind: "step", slug: "a", step: "draft", round: 2 },
    ]);
    const fixing = derive(
      [task("a", { flow: "qa-late" })],
      [
        docs(1),
        check(2),
        draft(3),
        check(4),
        qa(5, "changes"),
        draft(6, 2),
        check(7),
      ],
      flows,
    );
    expect(fixing.tasks.a!.phase).toBe("qa");
    expect(next(fixing, limits, new Set())).toEqual([
      { kind: "step", slug: "a", step: "qa", round: 2 },
    ]);
    const accepted = derive(
      [task("a", { flow: "qa-late" })],
      [
        docs(1),
        check(2),
        draft(3),
        check(4),
        qa(5, "changes"),
        draft(6, 2),
        check(7),
        qa(8, "accept", 2),
      ],
      flows,
    );
    expect(accepted.tasks.a!.phase).toBe("final");
    expect(next(accepted, limits, new Set())).toEqual([
      { kind: "step", slug: "a", step: "final", round: 2 },
    ]);
    const settled = derive(
      [task("a", { flow: "qa-late" })],
      [
        docs(1),
        check(2),
        draft(3),
        check(4),
        qa(5, "changes"),
        draft(6, 2),
        check(7),
        qa(8, "accept", 2),
        final(9, 2),
        check(10),
      ],
      flows,
    );
    expect(settled.tasks.a!.phase).toBe("merge");
    expect(next(settled, limits, new Set())).toEqual([
      { kind: "merge", slug: "a" },
    ]);
  });
}

describe("DAG steps first reached after a change round", () => {
  lateStepAfterChangeRoundTest();
  qaChangeRoundTest();
});

function unstartedSiblingRecords(): {
  flows: Record<string, FlowDefinition>;
  limits: Limits;
  draft: (seq: number, round?: number) => StepRecord;
  docs: (seq: number, round?: number) => StepRecord;
  check: (seq: number) => StepRecord;
  review: (
    seq: number,
    verdict: "approve" | "changes",
    round?: number,
  ) => StepRecord;
} {
  // `docs` shares no edge with the reviewer: round 1's change request ends
  // before it runs, and its own (empty) dependency set settles every round.
  const flowDef: FlowDefinition = {
    dag: true,
    steps: [
      { id: "draft", prompt: "implementer", alias: "implementer", after: [] },
      {
        id: "critique",
        prompt: "reviewer",
        alias: "reviewer",
        review: true,
        changeRequests: 2,
        after: ["draft"],
      },
      { id: "docs", prompt: "implementer", alias: "implementer", after: [] },
    ],
  };
  const limits: Limits = {
    flows: { sibling: flowDef },
    iterations: 1,
    planCheckRounds: 2,
  };
  const done = (seq: number, step: string, round = 1) =>
    rec(seq, {
      step,
      round,
      outcome: {
        ending: { ending: "integrate" },
        summary: "s",
        concerns: [],
        forward: [],
      },
    });
  return {
    flows: { sibling: flowDef },
    limits,
    draft: (seq, round) => done(seq, "draft", round),
    docs: (seq, round) => done(seq, "docs", round),
    check: (seq) => script(seq, { step: "checks", ok: true, checks: [] }),
    review: (seq, verdict, round = 1) =>
      rec(seq, {
        step: "critique",
        round,
        outcome: {
          ending: { ending: "integrate" },
          summary: "review",
          concerns: [],
          forward: [],
          verdict,
        },
      }),
  };
}

function unstartedSiblingTest(): void {
  it("runs a never-started parallel step once the fix round settles", () => {
    const { flows, limits, draft, check, review } = unstartedSiblingRecords();
    const changed = derive(
      [task("a", { flow: "sibling" })],
      [draft(1), check(2), review(3, "changes")],
      flows,
    );
    // The fix round replays its upstream first; the sibling waits its turn.
    expect(next(changed, limits, new Set())).toEqual([
      { kind: "step", slug: "a", step: "draft", round: 2 },
    ]);
    const accepted = derive(
      [task("a", { flow: "sibling" })],
      [
        draft(1),
        check(2),
        review(3, "changes"),
        draft(4, 2),
        check(5),
        review(6, "approve", 2),
      ],
      flows,
    );
    expect(accepted.tasks.a!.phase).toBe("docs");
    expect(next(accepted, limits, new Set())).toEqual([
      { kind: "step", slug: "a", step: "docs", round: 2 },
    ]);
  });
}

describe("DAG never-started siblings", () => {
  unstartedSiblingTest();
});
