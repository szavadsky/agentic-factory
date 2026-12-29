import {
  type FakeHarness,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import type { TurnRequest } from "../../src/harness/types.js";
import { whenTurn } from "./s2-helpers.js";
import { outcome } from "./test-env.js";

export function approveReview(harness: FakeHarness): void {
  harness.script(
    (req, ctx) => {
      ctx.writeOutcome(
        outcome({
          ending: { ending: "integrate" },
          summary: "approved",
          verdict: "approve",
          changeSummary: "approve change",
        }),
      );
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: "review" }), fallback: true },
  );
}

export function effortNotFoundStop(req: TurnRequest) {
  return fakeTurnResult(req, {
    stop: { kind: "infra", cause: "crash", details: "effort not found" },
  });
}
