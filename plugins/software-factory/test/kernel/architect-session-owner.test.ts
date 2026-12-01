import { describe, expect, it } from "bun:test";
import { planOwnerSelector } from "../../src/kernel/architect-session.js";
import type { ArchitectureFlow, StepRecord } from "../../src/kernel/types.js";

function flow(session: boolean): ArchitectureFlow {
  return {
    when: ["initial"],
    steps: [
      { id: "architect" },
      {
        id: "review",
        prompt: "p",
        alias: "a",
        ...(session ? { session } : {}),
      },
    ],
  } as ArchitectureFlow;
}

const reviewRecord = { step: "review" } as StepRecord;

describe("planOwnerSelector scopes sharing steps to the running flow", () => {
  it("one step id shares in one flow and starts fresh in another", () => {
    expect(planOwnerSelector(flow(true), undefined)(reviewRecord)).toBe(true);
    expect(planOwnerSelector(flow(false), undefined)(reviewRecord)).toBe(false);
  });

  it("selects only the architect turns without a running flow", () => {
    const select = planOwnerSelector(undefined, undefined);
    expect(select(reviewRecord)).toBe(false);
    expect(select({ step: "architect" } as StepRecord)).toBe(true);
  });
});
