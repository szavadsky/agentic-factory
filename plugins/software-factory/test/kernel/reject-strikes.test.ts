import { describe, expect, it } from "bun:test";
import {
  countRejectStrikes,
  rejectStrikeLimit,
  shouldParkOnReject,
  strikeScopeFor,
} from "../../src/kernel/reject-strikes.js";
import type { RejectStrikeScope } from "../../src/kernel/types.js";
import { DEFAULT_REJECT_STRIKES } from "../../src/kernel/reject-strikes-default.js";
import { review } from "./derive-builders.js";
import { rec } from "./helpers.js";

const scope = (patch: Partial<RejectStrikeScope> = {}): RejectStrikeScope => ({
  revision: 0,
  slug: "a",
  step: "review",
  ...patch,
});

describe("reject strikes", () => {
  it("counts current-revision rejects, ignoring stale ones", () => {
    const stale = { ...review(1, "reject"), revision: 0 };
    const first = { ...review(2, "reject"), revision: 1 };
    const second = { ...review(3, "reject", 2), revision: 1 };
    expect(countRejectStrikes([stale], scope({ revision: 1 }))).toBe(0);
    expect(
      countRejectStrikes([stale, first, second], scope({ revision: 1 })),
    ).toBe(2);
  });

  it("matches the current record's slug and step only", () => {
    const records = [
      review(1, "reject"),
      { ...review(2, "reject"), slug: "b" },
      rec(3, {
        step: "adjudicate",
        outcome: {
          status: "done",
          summary: "adjudicator reject",
          concerns: [],
          forward: [],
          verdict: "reject",
        },
      }),
      rec(4, { step: "implement" }),
    ];
    expect(countRejectStrikes(records, scope())).toBe(1);
    expect(countRejectStrikes(records, scope({ step: "adjudicate" }))).toBe(1);
  });

  it("skips unended records and non-reject verdicts", () => {
    const records = [
      { ...review(1, "reject"), endedAt: undefined },
      review(2, "approve"),
      review(3, "changes"),
      rec(4, { step: "review" }),
    ];
    expect(countRejectStrikes(records, scope())).toBe(0);
  });

  it("bounds the reducer window to the reduced prefix", () => {
    const records = [
      review(1, "reject"),
      review(2, "reject"),
      review(3, "reject"),
    ];
    expect(countRejectStrikes(records, scope({ throughSeq: 2 }))).toBe(2);
    expect(countRejectStrikes(records, scope({ throughSeq: 3 }))).toBe(3);
  });

  it("agrees over settle's prior-plus-current and the reducer's owned window", () => {
    const prior = [review(1, "reject"), review(2, "approve")];
    const current = review(3, "reject");
    const later = review(4, "reject");
    const settled = countRejectStrikes([...prior, current], scope());
    const reduced = countRejectStrikes(
      [...prior, current, later],
      strikeScopeFor(current, current.seq),
    );
    expect(settled).toBe(2);
    expect(reduced).toBe(settled);
  });

  it("scopes one record to its own key", () => {
    const current = { ...review(3, "reject"), revision: 2, slug: "b" };
    expect(strikeScopeFor(current)).toEqual({
      revision: 2,
      slug: "b",
      step: "review",
      throughSeq: undefined,
    });
    expect(strikeScopeFor(current, 3).throughSeq).toBe(3);
  });

  it("defaults the bound to two, honoring the step override", () => {
    expect(rejectStrikeLimit({})).toBe(2);
    expect(rejectStrikeLimit({})).toBe(DEFAULT_REJECT_STRIKES);
    expect(rejectStrikeLimit({ rejectStrikes: 1 })).toBe(1);
    expect(rejectStrikeLimit({ rejectStrikes: 3 })).toBe(3);
  });

  it("rounds below the bound, parks at it", () => {
    expect(shouldParkOnReject(1, {})).toBe(false);
    expect(shouldParkOnReject(2, {})).toBe(true);
    expect(shouldParkOnReject(3, {})).toBe(true);
    expect(shouldParkOnReject(1, { rejectStrikes: 1 })).toBe(true);
    expect(shouldParkOnReject(2, { rejectStrikes: 3 })).toBe(false);
  });
});
