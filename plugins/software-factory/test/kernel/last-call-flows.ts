/**
 * Review flows whose bound parks a reject on the call the test needs: the
 * last-call flow's first review is its last call (`changeRequests: 0`), and
 * the one-change flow honors one `changes` round before its last call. The
 * steps otherwise mirror the package default (QA included) so turn sequences
 * stay identical.
 */
export function lastCallReviewFlows(): Record<string, unknown> {
  return {
    "implement-review": {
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
        },
        {
          id: "review",
          prompt: "reviewer",
          alias: "reviewer",
          review: true,
          changeRequests: 0,
        },
        { id: "resolve", prompt: "steward", alias: "steward" },
      ],
    },
  };
}

/** One honored `changes` round, then the next review call is the last one. */
export function oneChangeReviewFlows(): Record<string, unknown> {
  return {
    "implement-review": {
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
        },
        {
          id: "review",
          prompt: "reviewer",
          alias: "reviewer",
          review: true,
          changeRequests: 1,
        },
        { id: "resolve", prompt: "steward", alias: "steward" },
      ],
    },
  };
}

/** Last-call spike flow: the spike's only review call is its last call. */
export function lastCallSpikeFlows(): Record<string, unknown> {
  return {
    spike: {
      steps: [
        {
          id: "implement",
          prompt: "implementer",
          schema: "implement",
          alias: "researcher",
        },
        {
          id: "review",
          prompt: "reviewer",
          alias: "reviewer",
          review: true,
          changeRequests: 0,
        },
      ],
    },
  };
}
