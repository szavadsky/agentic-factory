import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { removeTreeSync } from "../../src/core/fs-retry.js";
import {
  FakeHarness,
  type FakeTurnHandler,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import {
  cleanup,
  type E2EGoal,
  expectLaunch,
  makeGoal,
  recordsOf,
  stateOf,
} from "./e2e-helpers.js";
import {
  approve,
  architect,
  deliversOutside,
  outsideFile,
  pmWrites,
  typedTask,
} from "./task-catalogue-helpers.js";
import { outcome } from "./test-env.js";

async function runAnalysis(
  goal: E2EGoal,
  deliver: FakeTurnHandler,
): Promise<void> {
  const harness = new FakeHarness({ id: "fake" });
  harness.script(architect(goal, "continue"));
  harness.script(pmWrites(goal, typedTask("probe", "analysis")));
  harness.script(deliver);
  harness.script(approve());
  harness.script(architect(goal, "done"));
  await expectLaunch(0, goal.repo, harness, 2);
}

async function agentSteps(goal: E2EGoal): Promise<string[]> {
  return (await recordsOf(goal))
    .filter((r) => r.slug === "probe" && r.actor === "agent")
    .map((r) => r.step);
}

describe("analysis task type", () => {
  it("finishes a no-commit analysis with its report and no merge", async () => {
    const goal = makeGoal();
    const delivered = outsideFile("analysis.md");
    try {
      const mainTip = goal.repo.git(["rev-parse", "main"]).stdout;
      await runAnalysis(
        goal,
        deliversOutside(
          delivered.file,
          "# Tradeoff\n",
          "weighed the options",
          "weigh tradeoffs",
        ),
      );
      expect((await stateOf(goal.goalDir)).tasks.probe!.status).toBe(
        "finished",
      );
      expect(await agentSteps(goal)).toEqual(["implement", "review"]);
      const records = await recordsOf(goal);
      expect(
        records.filter((r) => r.slug === "probe" && r.step === "merge"),
      ).toEqual([]);
      expect(
        records.some((r) => r.slug === "probe" && r.step === "finish"),
      ).toBe(true);
      expect(goal.repo.git(["rev-parse", "factory/demo"]).stdout).toBe(mainTip);
    } finally {
      removeTreeSync(delivered.dir);
      cleanup(goal);
    }
  });

  it("reviews and merges an analysis that changed the tree", async () => {
    const goal = makeGoal();
    try {
      const mainTip = goal.repo.git(["rev-parse", "main"]).stdout;
      await runAnalysis(goal, (req, ctx) => {
        fs.writeFileSync(path.join(req.cwd!, "analysis.md"), "# Demarcation\n");
        ctx.writeOutcome(
          outcome({
            ending: { ending: "integrate" },
            summary: "committed the analysis",
            changeSummary: "add analysis.md",
          }),
        );
        return fakeTurnResult(req);
      });
      expect((await stateOf(goal.goalDir)).tasks.probe!.status).toBe("merged");
      expect(await agentSteps(goal)).toEqual(["implement", "review"]);
      expect(goal.repo.git(["rev-parse", "factory/demo"]).stdout).not.toBe(
        mainTip,
      );
    } finally {
      cleanup(goal);
    }
  });
});
