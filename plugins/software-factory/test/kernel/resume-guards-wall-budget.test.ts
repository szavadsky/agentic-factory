import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { dispatch } from "../../src/cli/dispatch.js";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { testPriceSource } from "../helpers/price-source.js";
import {
  drainedAfterAlpha,
  goalStore,
  outcome,
  setLimits,
} from "./resume-helpers.js";

describe("resume guards — holds and budgets", () => {
  it("an exhausted wall budget sends the relaunch to the boundary", async () => {
    const { repo, goalDir } = await drainedAfterAlpha();
    try {
      // Iteration 1 started seconds ago; a sub-millisecond budget is long spent.
      setLimits(repo, "iterationMinutes: 0.00001");

      const second = new FakeHarness({ id: "fake" });
      second.script((req, ctx) => {
        ctx.writeOutcome(
          outcome({ summary: "still going", decision: "continue" }),
        );
        return fakeTurnResult(req);
      });
      second.script((req, ctx) => {
        ctx.writeOutcome(outcome({ summary: "no changes" }));
        return fakeTurnResult(req);
      });
      // Extra scripts in case the fresh iteration still admits beta before
      // its own wall clock trips; the assertion only needs no resume.
      second.script((req, ctx) => {
        fs.writeFileSync(path.join(req.cwd!, "beta.txt"), "beta\n", "utf8");
        ctx.writeOutcome(outcome({ summary: "beta added" }));
        return fakeTurnResult(req);
      });
      second.script((req, ctx) => {
        ctx.writeOutcome(
          outcome({ summary: "beta approved", verdict: "approve" }),
        );
        return fakeTurnResult(req);
      });
      await dispatch(
        ["run", "--repo", repo.dir, "--goal", "demo", "--iterations", "1"],
        {
          harnesses: { fake: second },
          priceSource: testPriceSource(repo.dir),
        },
      );

      const store = goalStore(goalDir);
      const records = await store.listRecords();
      expect(
        records.filter(
          (r) =>
            r.actor === "agent" && r.step === "architect" && r.iteration === 2,
        ).length,
      ).toBe(1);
      // Nothing resumed in iteration 1: beta either landed in iteration 2 or
      // stayed undispatched behind the wall drain.
      expect(
        records.filter((r) => r.slug === "beta" && r.iteration === 1),
      ).toHaveLength(0);
    } finally {
      repo.cleanup();
    }
  }, 120_000);
});
