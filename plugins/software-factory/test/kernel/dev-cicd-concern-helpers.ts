import type { FlowDefinition, Limits } from "../../src/kernel/types.js";

export function makeFlow(): FlowDefinition {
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
    ],
  };
}

export function makeLimits(flows: Record<string, FlowDefinition>): Limits {
  return {
    flows,
    iterations: 2,
    planCheckRounds: 2,
  };
}
