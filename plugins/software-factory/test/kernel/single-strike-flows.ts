/**
 * Single-strike flows for tests whose park path predates the strike budget:
 * one reject parks, as before. The steps mirror the package default (QA
 * included) so turn sequences stay identical.
 */
export function singleStrikeReviewFlows(): Record<string, unknown> {
  return {
    "implement-review": {
      steps: [
        { id: "implement", prompt: "implementer", alias: "implementer" },
        {
          id: "qa",
          prompt: "qa",
          alias: "qa",
          qa: true,
          changeRequests: 2,
        },
        {
          id: "review",
          prompt: "reviewer",
          alias: "reviewer",
          review: true,
          changeRequests: 2,
          rejectStrikes: 1,
        },
        { id: "resolve", prompt: "steward", alias: "steward" },
      ],
    },
  };
}

/**
 * Single-strike spike flow: the spike's only review parks on its reject, as
 * before the strike budget.
 */
export function singleStrikeSpikeFlows(): Record<string, unknown> {
  return {
    spike: {
      steps: [
        { id: "implement", prompt: "implementer", alias: "researcher" },
        {
          id: "review",
          prompt: "reviewer",
          alias: "reviewer",
          review: true,
          changeRequests: 0,
          rejectStrikes: 1,
        },
      ],
    },
  };
}
