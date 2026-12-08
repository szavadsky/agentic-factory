import { describe, expect, it } from "bun:test";
import { derive } from "../../src/kernel/derive.js";
import type {
  Cause,
  FlowDefinition,
  StepRecord,
} from "../../src/kernel/types.js";
import { doneCheck, implement, review } from "./derive-builders.js";
import { cause, causeText, rec, script, task } from "./helpers.js";
import { outcome } from "./test-env.js";

const implementReview = (
  reviewPatch: Record<string, unknown> = {},
): Record<string, FlowDefinition> => ({
  "implement-review": {
    steps: [
      { id: "implement", prompt: "implementer", alias: "implementer" },
      {
        id: "review",
        prompt: "reviewer",
        alias: "reviewer",
        review: true,
        changeRequests: 2,
        ...reviewPatch,
      },
    ],
  },
});

const adjudicated = (): Record<string, FlowDefinition> => ({
  "implement-review": {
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
      { id: "resolve", prompt: "steward", alias: "steward" },
    ],
  },
});

const validated = (iterateAuthor: boolean): Record<string, FlowDefinition> => ({
  "implement-review": {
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
        id: "review2",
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
        iterateAuthor,
      },
      { id: "resolve", prompt: "steward", alias: "steward" },
    ],
  },
});

const adjudicateRecord = (
  seq: number,
  verdict: "approve" | "changes" | "reject",
  round = 1,
): StepRecord =>
  rec(seq, {
    step: "adjudicate",
    round,
    startedAt: new Date(seq).toISOString(),
    outcome: {
      status: "done",
      summary: `adjudicate r${round}`,
      concerns: [],
      forward: [],
      verdict,
    },
  });

const namedReview = (
  seq: number,
  step: string,
  verdict: "approve" | "changes" | "reject",
  round = 1,
  findings: string[] = [],
): StepRecord =>
  rec(seq, {
    step,
    round,
    startedAt: new Date(seq).toISOString(),
    outcome: outcome({
      summary: `${step} r${round}`,
      verdict,
      changeSummary: `${step} r${round}`,
      ...(findings.length > 0 ? { findings } : {}),
    }),
  });

const parkRecord = (seq: number, revision: number, causeValue: Cause) =>
  script(seq, {
    step: "park",
    ok: true,
    cause: causeValue,
    revision,
    startedAt: new Date(seq).toISOString(),
  });

describe("reducer starts the fix round below the strike bound", () => {
  it("starts the next fix round on a first review reject under the default bound", () => {
    const state = derive(
      [task("a")],
      [implement(1), doneCheck(2), review(3, "reject")],
    );
    expect(state.tasks.a!.status).toBe("ready");
    expect(state.tasks.a!.phase).toBe("implement");
    expect(state.tasks.a!.round).toBe(2);
    expect(state.tasks.a!.park).toBeUndefined();
    expect(state.tasks.a!.verdict).toBe("changes");
  });

  it("grants the replay call when the first reject arrives on the last call", () => {
    const records = [
      implement(1),
      doneCheck(2),
      review(3, "changes"),
      implement(4, 2),
      doneCheck(5),
      review(6, "changes", 2),
      implement(7, 3),
      doneCheck(8),
      review(9, "reject", 3),
    ];
    const rejected = derive([task("a")], records);
    expect(rejected.tasks.a!.status).toBe("ready");
    expect(rejected.tasks.a!.phase).toBe("implement");
    expect(rejected.tasks.a!.round).toBe(4);
    expect(rejected.tasks.a!.park).toBeUndefined();

    const replayed = derive(
      [task("a")],
      [...records, implement(10, 4), doneCheck(11), review(12, "approve", 4)],
    );
    expect(replayed.tasks.a!.park).toBeUndefined();
    expect(replayed.tasks.a!.pendingSignal).toBeUndefined();
    expect(replayed.tasks.a!.phase).toBe("merge");
  });

  it("parks review-rejected once the default bound's second strike lands", () => {
    const state = derive(
      [task("a")],
      [
        implement(1),
        doneCheck(2),
        review(3, "reject"),
        implement(4, 2),
        doneCheck(5),
        review(6, "reject", 2),
      ],
    );
    expect(state.tasks.a!.status).toBe("ready");
    expect(state.tasks.a!.phase).toBe("parked");
    expect(causeText(state.tasks.a!.park)).toContain("review-rejected");
  });

  it("parks a single-strike review on its first reject, as before", () => {
    const state = derive(
      [task("a")],
      [implement(1), doneCheck(2), review(3, "reject")],
      implementReview({ rejectStrikes: 1 }),
    );
    expect(state.tasks.a!.phase).toBe("parked");
    expect(causeText(state.tasks.a!.park)).toContain("review-rejected");
  });

  it("spends no strike on an old-revision reject", () => {
    const state = derive(
      [task("a", { revision: 1 })],
      [
        review(1, "reject"),
        implement(2, 1, { revision: 1 }),
        { ...review(3, "reject", 1), revision: 1 },
      ],
    );
    expect(state.tasks.a!.phase).toBe("implement");
    expect(state.tasks.a!.park).toBeUndefined();
  });
});

describe("reducer replays adjudicator rejects below the bound", () => {
  it("starts the next fix round on a first adjudicator reject", () => {
    const state = derive(
      [task("a")],
      [
        implement(1),
        doneCheck(2),
        review(3, "changes"),
        adjudicateRecord(4, "reject"),
      ],
      adjudicated(),
    );
    expect(state.tasks.a!.status).toBe("ready");
    expect(state.tasks.a!.phase).toBe("implement");
    expect(state.tasks.a!.round).toBe(2);
    expect(state.tasks.a!.park).toBeUndefined();
  });

  it("parks review-rejected once the adjudicator's strikes reach the bound", () => {
    const state = derive(
      [task("a")],
      [
        implement(1),
        doneCheck(2),
        review(3, "changes"),
        adjudicateRecord(4, "reject"),
        implement(5, 2),
        doneCheck(6),
        review(7, "changes", 2),
        adjudicateRecord(8, "reject", 2),
      ],
      adjudicated(),
    );
    expect(state.tasks.a!.phase).toBe("parked");
    expect(causeText(state.tasks.a!.park)).toContain("review-rejected");
  });
});

describe("reducer replays validate rejects below the bound", () => {
  it("starts the next fix round on a validate-run review reject", () => {
    const state = derive(
      [task("a")],
      [implement(1), namedReview(2, "review", "reject")],
      validated(true),
    );
    expect(state.tasks.a!.status).toBe("ready");
    expect(state.tasks.a!.phase).toBe("implement");
    expect(state.tasks.a!.park).toBeUndefined();
  });

  it("parks a validate-run review on its second reject", () => {
    const state = derive(
      [task("a")],
      [
        implement(1),
        namedReview(2, "review", "reject"),
        implement(3, 2),
        namedReview(4, "review", "reject", 2),
      ],
      validated(true),
    );
    expect(state.tasks.a!.phase).toBe("parked");
    expect(causeText(state.tasks.a!.park)).toContain("review-rejected");
  });

  it.each([true, false])(
    "starts the next fix round on a validate adjudicator reject with iterateAuthor %s",
    (iterateAuthor) => {
      const state = derive(
        [task("a")],
        [
          implement(1),
          namedReview(2, "review", "changes", 1, ["task.txt:1 first"]),
          namedReview(3, "review2", "changes", 1, ["task.txt:1 second"]),
          adjudicateRecord(4, "reject"),
        ],
        validated(iterateAuthor),
      );
      expect(state.tasks.a!.status).toBe("ready");
      expect(state.tasks.a!.phase).toBe("implement");
      expect(state.tasks.a!.park).toBeUndefined();
    },
  );

  it("parks a validate adjudicator on its second reject", () => {
    const state = derive(
      [task("a")],
      [
        implement(1),
        namedReview(2, "review", "changes", 1, ["task.txt:1 first"]),
        namedReview(3, "review2", "changes", 1, ["task.txt:1 second"]),
        adjudicateRecord(4, "reject"),
        implement(5, 2),
        namedReview(6, "review", "changes", 2, ["task.txt:1 again"]),
        namedReview(7, "review2", "approve", 2),
        adjudicateRecord(8, "reject", 2),
      ],
      validated(true),
    );
    expect(state.tasks.a!.phase).toBe("parked");
    expect(causeText(state.tasks.a!.park)).toContain("review-rejected");
  });
});

describe("reducer keeps stored live parks terminal", () => {
  it("derives parked from the settle-written park record", () => {
    const state = derive(
      [task("a")],
      [
        implement(1),
        doneCheck(2),
        review(3, "reject"),
        parkRecord(4, 0, cause("review rejected: not salvageable")),
      ],
    );
    expect(state.tasks.a!.status).toBe("parked");
    expect(causeText(state.tasks.a!.cause)).toContain("review-rejected");
  });
});
