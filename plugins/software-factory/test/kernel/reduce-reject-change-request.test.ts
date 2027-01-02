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

const adjudicated = (
  reviewChangeRequests = 2,
): Record<string, FlowDefinition> => ({
  "implement-review": {
    steps: [
      { id: "implement", prompt: "implementer", alias: "implementer" },
      {
        id: "review",
        prompt: "reviewer",
        alias: "reviewer",
        review: true,
        changeRequests: reviewChangeRequests,
      },
      {
        id: "adjudicate",
        prompt: "adjudicator",
        alias: "reviewer",
        adjudicate: "all",
      },
    ],
    on: {
      conflict: { id: "resolve", prompt: "steward", alias: "steward" },
    },
  },
});

const validated = (
  iterateAuthor: boolean,
  authorChangeRequests?: number,
): Record<string, FlowDefinition> => ({
  "implement-review": {
    steps: [
      {
        id: "implement",
        prompt: "implementer",
        alias: "implementer",
        ...(authorChangeRequests !== undefined
          ? { changeRequests: authorChangeRequests }
          : {}),
      },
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
    ],
    on: {
      conflict: { id: "resolve", prompt: "steward", alias: "steward" },
    },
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
      ending: { ending: "integrate" },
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
      ending: { ending: "integrate" },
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

describe("reducer reject spends the change-request bound", () => {
  it("starts the next fix round on a round-1 review reject", () => {
    const state = derive(
      [task("a")],
      [implement(1), doneCheck(2), review(3, "reject")],
    );
    expect(state.tasks.a!.status).toBe("ready");
    expect(state.tasks.a!.phase).toBe("implement");
    expect(state.tasks.a!.round).toBe(2);
    expect(state.tasks.a!.park).toBeUndefined();
    expect(state.tasks.a!.verdict).toBe("changes");
    expect(state.tasks.a!.launches["review"]?.changeRequests).toBe(1);
  });

  it("parks on the last-call reject after two rejects spent the bound", () => {
    const state = derive(
      [task("a")],
      [
        implement(1),
        doneCheck(2),
        review(3, "reject"),
        implement(4, 2),
        doneCheck(5),
        review(6, "reject", 2),
        implement(7, 3),
        doneCheck(8),
        review(9, "reject", 3),
      ],
    );
    expect(state.tasks.a!.phase).toBe("parked");
    expect(causeText(state.tasks.a!.park)).toContain(
      "change-requests-exhausted",
    );
  });

  it("parks a bound-zero review on its first reject", () => {
    const state = derive(
      [task("a")],
      [implement(1), doneCheck(2), review(3, "reject")],
      implementReview({ changeRequests: 0 }),
    );
    expect(state.tasks.a!.phase).toBe("parked");
    expect(causeText(state.tasks.a!.park)).toContain(
      "change-requests-exhausted",
    );
  });

  it("counts changes and rejects against the one bound", () => {
    const state = derive(
      [task("a")],
      [
        implement(1),
        doneCheck(2),
        review(3, "changes"),
        implement(4, 2),
        doneCheck(5),
        review(6, "reject", 2),
        implement(7, 3),
        doneCheck(8),
        review(9, "reject", 3),
      ],
    );
    expect(state.tasks.a!.phase).toBe("parked");
    expect(causeText(state.tasks.a!.park)).toContain(
      "change-requests-exhausted",
    );
    expect(state.tasks.a!.launches["review"]?.changeRequests).toBe(3);
  });

  it("ignores a pre-revision reject when counting the bound", () => {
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

describe("reducer adjudicator rejects on the bound", () => {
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

  it("parks once adjudicator rejects reach its bound", () => {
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
        implement(9, 3),
        doneCheck(10),
        review(11, "changes", 3),
        adjudicateRecord(12, "reject", 3),
      ],
      adjudicated(5),
    );
    expect(state.tasks.a!.phase).toBe("parked");
    expect(causeText(state.tasks.a!.park)).toContain(
      "change-requests-exhausted",
    );
  });
});

describe("reducer validate rejects go to the adjudicator", () => {
  it("advances a validate-run review reject to the next review", () => {
    const state = derive(
      [task("a")],
      [implement(1), namedReview(2, "review", "reject")],
      validated(true),
    );
    expect(state.tasks.a!.phase).toBe("review2");
    expect(state.tasks.a!.park).toBeUndefined();
  });

  it("runs the adjudicator after the run when a review rejected", () => {
    const state = derive(
      [task("a")],
      [
        implement(1),
        namedReview(2, "review", "reject"),
        namedReview(3, "review2", "approve"),
      ],
      validated(true),
    );
    expect(state.tasks.a!.phase).toBe("adjudicate");
    expect(state.tasks.a!.park).toBeUndefined();
  });

  it("advances past the run when the adjudicator approves a reject", () => {
    const state = derive(
      [task("a")],
      [
        implement(1),
        namedReview(2, "review", "reject"),
        namedReview(3, "review2", "approve"),
        adjudicateRecord(4, "approve"),
      ],
      validated(true),
    );
    expect(state.tasks.a!.phase).toBe("merge");
    expect(state.tasks.a!.park).toBeUndefined();
  });

  it.each([true, false])(
    "spends the author bound on a validate adjudicator reject (iterateAuthor %s)",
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
      expect(state.tasks.a!.launches["implement"]?.changeRequests).toBe(1);
    },
  );

  it("parks a validate adjudicator reject once the author bound is spent", () => {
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
      validated(true, 1),
    );
    expect(state.tasks.a!.phase).toBe("parked");
    expect(causeText(state.tasks.a!.park)).toContain(
      "change-requests-exhausted",
    );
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
