import type { FlowDefinition, StepRecord } from "../../src/kernel/types.js";
import { rec } from "./helpers.js";
import { outcome } from "./test-env.js";

/** The development flow with one adjudicator step after its review. */
export function adjudicatedFlow(
  mode: "last" | "all",
  opts: { changeRequests?: number } = {},
) {
  const changeRequests = opts.changeRequests ?? 2;
  return {
    "implement-review": {
      steps: [
        { id: "qa", enabled: false },
        {
          id: "implement",
          prompt: "implementer",
          schema: "implement",
          alias: "implementer",
        },
        {
          id: "review",
          prompt: "reviewer",
          alias: "reviewer",
          review: true,
          changeRequests,
        },
        {
          id: "adjudicate",
          prompt: "adjudicator",
          alias: "reviewer",
          adjudicate: mode,
        },
        { id: "resolve", prompt: "steward", alias: "steward" },
      ],
    },
  };
}

export function agentRecords(records: StepRecord[]): StepRecord[] {
  return records
    .filter((r) => r.slug === "task" && r.actor === "agent")
    .sort((a, b) => a.seq - b.seq);
}

export function qaReviewAdjudicatedFlow(): FlowDefinition {
  return {
    steps: [
      {
        id: "implement",
        prompt: "implementer",
        schema: "implement",
        alias: "implementer",
      },
      {
        id: "qa",
        prompt: "qa",
        alias: "qa",
        qa: true,
        changeRequests: 2,
        deliverable: "verdict",
      },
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
        adjudicate: "last",
      },
    ],
  };
}

export function reviewChangesRecord(seq: number, round: number): StepRecord {
  return rec(seq, {
    slug: "task",
    step: "review",
    round,
    launchKind: "change-request",
    outcome: outcome({
      ending: { ending: "integrate" },
      summary: "1. task.txt:1 needs v2",
      verdict: "changes",
    }),
  });
}
