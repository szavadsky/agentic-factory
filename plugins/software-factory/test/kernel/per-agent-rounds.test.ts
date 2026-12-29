import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  type FakeHarness,
  type FakeTurnHandler,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import type { TurnRequest } from "../../src/harness/types.js";
import { task } from "./helpers.js";
import { whenTurn } from "./s2-helpers.js";
import { runDispatchScenario } from "./scenario-helpers.js";
import { outcome } from "./test-env.js";

type WriteCtx = { writeOutcome(value: unknown): void };

const implement =
  (version: string): FakeTurnHandler =>
  (req: TurnRequest, ctx: WriteCtx) => {
    fs.writeFileSync(path.join(req.cwd!, "task.txt"), `${version}\n`, "utf8");
    ctx.writeOutcome(
      outcome({
        ending: { ending: "integrate" },
        summary: version,
        changeSummary: version,
      }),
    );
    return fakeTurnResult(req);
  };

const qaChanges =
  (finding: string): FakeTurnHandler =>
  (req: TurnRequest, ctx: WriteCtx) => {
    ctx.writeOutcome(
      outcome({
        ending: { ending: "integrate" },
        summary: finding,
        qa: { verdict: "changes", findings: [finding] },
      }),
    );
    return fakeTurnResult(req);
  };

const qaAccept: FakeTurnHandler = (req: TurnRequest, ctx: WriteCtx) => {
  ctx.writeOutcome(
    outcome({
      ending: { ending: "integrate" },
      summary: "accepted",
      qa: { verdict: "accept" },
    }),
  );
  return fakeTurnResult(req);
};

const reviewChanges =
  (reviews: string[], finding: string): FakeTurnHandler =>
  (req: TurnRequest, ctx: WriteCtx) => {
    reviews.push(req.prompt);
    ctx.writeOutcome(
      outcome({
        ending: { ending: "integrate" },
        summary: `1. ${finding}`,
        verdict: "changes",
        changeSummary: "request changes",
      }),
    );
    return fakeTurnResult(req);
  };

const reviewApprove =
  (reviews: string[]): FakeTurnHandler =>
  (req: TurnRequest, ctx: WriteCtx) => {
    reviews.push(req.prompt);
    ctx.writeOutcome(
      outcome({
        ending: { ending: "integrate" },
        summary: "approved",
        verdict: "approve",
        changeSummary: "approve task.txt",
      }),
    );
    return fakeTurnResult(req);
  };

/** QA spends both of its change requests; the reviewer then spends its own two. */
function scriptFlow(harness: FakeHarness): string[] {
  const reviews: string[] = [];
  const qa = { when: whenTurn({ step: "qa" }) };
  harness.script(implement("v1"));
  harness.script(qaChanges("task.txt:1 needs v2"), qa);
  harness.script(implement("v2"));
  harness.script(qaChanges("task.txt:1 needs v3"), qa);
  harness.script(implement("v3"));
  harness.script(qaAccept, qa);
  harness.script(reviewChanges(reviews, "task.txt:1 needs v4"));
  harness.script(implement("v4"));
  harness.script(qaAccept, qa);
  harness.script(reviewChanges(reviews, "task.txt:1 needs v5"));
  harness.script(implement("v5"));
  harness.script(qaAccept, qa);
  harness.script(reviewApprove(reviews));
  return reviews;
}

/** The flow spends its three review turns. */
function expectReviewCalls(reviews: string[]): void {
  expect(reviews).toHaveLength(3);
}

describe("per-agent rounds", () => {
  it("gives the reviewer its own change requests after QA spent both", async () => {
    let reviews: string[] = [];
    await runDispatchScenario({
      tasks: [task("task", { scope: ["task.txt"] })],
      script: (harness) => {
        reviews = scriptFlow(harness);
      },
      assert: ({ dispatch, state }) => {
        expect(dispatch.reason).toBe("boundary");
        expectReviewCalls(reviews);

        expect(state.tasks.task!.status).toBe("merged");
        expect(state.tasks.task!.launches.qa).toEqual({
          glitches: 0,
          changeRequests: 2,
          failures: 0,
        });
        expect(state.tasks.task!.launches.review).toEqual({
          glitches: 0,
          changeRequests: 2,
          failures: 0,
        });
      },
    });
  });
});
