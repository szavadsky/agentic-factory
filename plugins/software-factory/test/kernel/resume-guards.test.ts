import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { expectDispatch } from "./e2e-helpers.js";
import { drainedAfterAlpha, goalStore, setLimits } from "./resume-helpers.js";
import { outcome } from "./test-env.js";

describe("resume guards — turn budget", () => {
  it("an exhausted turn budget sends the relaunch to the boundary", async () => {
    const { repo, goalDir } = await drainedAfterAlpha();
    try {
      // Iteration 1 spent two settled turns (alpha implement + review).
      setLimits(repo, "turns: 2");

      const second = new FakeHarness({ id: "fake" });
      second.script((req, ctx) => {
        fs.appendFileSync(
          path.join(goalDir, "plan.md"),
          "\n## architect edit on relaunch\n",
          "utf8",
        );
        ctx.writeOutcome(
          outcome({ summary: "still going", decision: "continue" }),
        );
        return fakeTurnResult(req);
      });
      second.script((req, ctx) => {
        ctx.writeOutcome(outcome({ summary: "no changes" }));
        return fakeTurnResult(req);
      });
      second.script((req, ctx) => {
        fs.writeFileSync(path.join(req.cwd!, "beta.txt"), "beta\n", "utf8");
        ctx.writeOutcome(
          outcome({
            ending: { ending: "integrate" },
            summary: "beta added",
            changeSummary: "add beta.txt",
          }),
        );
        return fakeTurnResult(req);
      });
      second.script((req, ctx) => {
        ctx.writeOutcome(
          outcome({
            ending: { ending: "integrate" },
            summary: "beta approved",
            verdict: "approve",
            changeSummary: "add beta.txt",
          }),
        );
        return fakeTurnResult(req);
      });
      await expectDispatch(
        3,
        ["run", "--repo", repo.dir, "--goal", "demo", "--iterations", "1"],
        { harnesses: { fake: second } },
      );

      const store = goalStore(goalDir);
      const records = await store.listRecords();
      // The spent budget drains through dispatch to the boundary; the next
      // iteration runs beta.
      expect(
        records.filter(
          (r) =>
            r.actor === "agent" && r.step === "architect" && r.iteration === 2,
        ).length,
      ).toBe(1);
      const beta = records.filter((r) => r.slug === "beta");
      expect(beta.length).toBeGreaterThan(0);
      expect(beta.every((r) => r.iteration === 2)).toBe(true);
    } finally {
      repo.cleanup();
    }
  });
});
