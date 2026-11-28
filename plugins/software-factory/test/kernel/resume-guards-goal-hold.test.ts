import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { derive } from "../../src/kernel/derive.js";
import { postSteer } from "../../src/kernel/mailbox.js";
import { expectDispatch } from "./e2e-helpers.js";
import { drainedAfterAlpha, goalStore, outcome } from "./resume-helpers.js";

describe("resume guards — holds and budgets", () => {
  it("a goal hold sends the relaunch to the boundary instead of resuming", async () => {
    const { repo, goalDir } = await drainedAfterAlpha();
    try {
      const store = goalStore(goalDir);
      await postSteer(store, "s1", "Hold the goal.");
      fs.mkdirSync(path.join(goalDir, "mailbox/holds"), { recursive: true });
      fs.writeFileSync(
        path.join(goalDir, "mailbox/holds/s1.yaml"),
        "slugs: []\ngoal: true\n",
        "utf8",
      );

      const second = new FakeHarness({ id: "fake" });
      second.script((req, ctx) => {
        ctx.writeOutcome(
          outcome({ summary: "still going", decision: "continue" }),
        );
        return fakeTurnResult(req);
      });
      for (let i = 0; i < 3; i++) {
        second.script((req, ctx) => {
          ctx.writeOutcome(
            outcome({ summary: "still going", decision: "continue" }),
          );
          return fakeTurnResult(req);
        });
      }
      await expectDispatch(
        3,
        ["run", "--repo", repo.dir, "--goal", "demo", "--iterations", "1"],
        { harnesses: { fake: second } },
      );

      const records = await goalStore(goalDir).listRecords();
      const state = derive(await goalStore(goalDir).listTasks(), records);
      // Boundary ran for iteration 2; the hold drained dispatch, so beta
      // stayed ready instead of resuming in iteration 1.
      expect(
        records.filter(
          (r) =>
            r.actor === "agent" && r.step === "architect" && r.iteration === 2,
        ).length,
      ).toBe(1);
      expect(state.tasks.beta!.status).toBe("ready");
      expect(records.filter((r) => r.slug === "beta")).toHaveLength(0);
    } finally {
      repo.cleanup();
    }
  }, 120_000);
});
