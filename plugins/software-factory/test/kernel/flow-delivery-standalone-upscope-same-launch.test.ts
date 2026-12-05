import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import yaml from "yaml";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { createFolderStore } from "../../src/kernel/store.js";
import {
  cleanup as cleanupGoal,
  expectLaunch,
  makeGoal,
  simpleTask,
  stateOf,
  writeTask as writeGoalTask,
  writePlan,
} from "./e2e-helpers.js";
import { causeText } from "./helpers.js";
import { scriptStallLeave } from "./s2-helpers.js";
import { outcome } from "./test-env.js";

function readClass(goalDir: string): unknown {
  return yaml.parse(fs.readFileSync(path.join(goalDir, "class.yaml"), "utf8"));
}

function registerImplementerUpscopeInSameLaunch(): void {
  it("parks on implementer status=upscope and runs the architect in the same launch", async () => {
    const goal = makeGoal({ classYaml: "class: task\nslug: solo\n" });
    try {
      writeGoalTask(goal.goalDir, simpleTask("solo", "solo.txt"));
      const harness = new FakeHarness({ id: "fake" });
      let implementerPrompt = "";
      harness.script((req, ctx) => {
        implementerPrompt = req.prompt;
        fs.writeFileSync(path.join(req.cwd!, "solo.txt"), "v1\n", "utf8");
        ctx.writeOutcome(
          outcome({
            status: "upscope",
            summary: "needs an architect: two services, not one",
          }),
        );
        return fakeTurnResult(req);
      });
      scriptStallLeave(harness, ["solo"]);
      let architectPrompt = "";
      harness.script((req, ctx) => {
        architectPrompt = req.prompt;
        writePlan(goal.goalDir, "# Plan\n\nSplit the boundary.\n");
        ctx.writeOutcome(
          outcome({ summary: "planned the split", decision: "done" }),
        );
        return fakeTurnResult(req);
      });

      // Iteration 1 escalates through the launch: the class rewrite skips the
      // front stop and admits the architect instead of ending the launch.
      await expectLaunch(0, goal.repo, harness, 1);
      expect(implementerPrompt.length).toBeGreaterThan(0);
      expect(architectPrompt).toContain("You are the architect");

      const store = createFolderStore(
        goal.goalDir,
        undefined,
        {},
        undefined,
        goal.recordsDir,
      );
      const records = await store.listRecords();
      expect(
        records.find((record) => record.step === "architect")?.iteration,
      ).toBe(1);
      expect(records.filter((record) => record.step === "front-stop")).toEqual(
        [],
      );
      // The upscope settles before the review step, so no review turn ran.
      expect(records.some((record) => record.step === "review")).toBe(false);
      const escalated = await stateOf(goal.goalDir);
      expect(escalated.tasks.solo!.status).toBe("parked");
      expect(causeText(escalated.tasks.solo!.cause)).toMatch(/^upscope: /);
      expect(escalated.goal).toBe("done");
      expect(readClass(goal.goalDir)).toEqual({ class: "bigger" });

      // The task's branch is kept: the implementer's commit survives the park.
      const taskBranch = goal.repo
        .git(["rev-parse", "--verify", "factory-task/demo/solo"])
        .stdout.trim();
      expect(taskBranch.length).toBeGreaterThan(0);
    } finally {
      cleanupGoal(goal);
    }
  }, 90_000);
}

describe("standalone implementer upscope", () => {
  registerImplementerUpscopeInSameLaunch();
});

function registerSameLaunchUpscope(): void {
  it("reaches the architect in the same launch with the parked branch and concerns in the pack", async () => {
    const goal = makeGoal({ classYaml: "class: task\nslug: solo\n" });
    try {
      writeGoalTask(goal.goalDir, simpleTask("solo", "solo.txt"));
      const harness = new FakeHarness({ id: "fake" });
      let implementerWorktree = "";
      const concernText =
        "one service cannot carry both seams; split the boundary";
      harness.script((req, ctx) => {
        implementerWorktree = req.cwd!;
        fs.writeFileSync(path.join(req.cwd!, "solo.txt"), "v1\n", "utf8");
        ctx.writeOutcome(
          outcome({
            summary: "implemented the first seam",
            changeSummary: "add solo.txt",
          }),
        );
        return fakeTurnResult(req);
      });
      harness.script((req, ctx) => {
        ctx.writeOutcome(
          outcome({
            summary: "needs an architect: two services, not one",
            verdict: "approve",
            changeSummary: "add solo.txt",
            upscope: "yes",
            concerns: [
              {
                kind: "risk",
                calibration: "architect",
                text: concernText,
                evidence: "solo.txt",
              },
            ],
          }),
        );
        return fakeTurnResult(req);
      });
      scriptStallLeave(harness, ["solo"]);
      let architectPrompt = "";
      harness.script((req, ctx) => {
        architectPrompt = req.prompt;
        writePlan(goal.goalDir, "# Plan\n\nSplit the boundary.\n");
        ctx.writeOutcome(
          outcome({ summary: "planned the split", decision: "done" }),
        );
        return fakeTurnResult(req);
      });

      await expectLaunch(0, goal.repo, harness);

      expect(architectPrompt).toContain("You are the architect");
      expect(architectPrompt).toContain("iterations/1/context-pack.md");
      const store = createFolderStore(
        goal.goalDir,
        undefined,
        {},
        undefined,
        goal.recordsDir,
      );
      const records = await store.listRecords();
      // The architect ran in the escalation's own iteration, and no front stop
      // ended the goal before it.
      expect(
        records.find((record) => record.step === "architect")?.iteration,
      ).toBe(1);
      expect(records.filter((record) => record.step === "front-stop")).toEqual(
        [],
      );
      expect(readClass(goal.goalDir)).toEqual({ class: "bigger" });

      const branchTip = goal.repo
        .git(["rev-parse", "--verify", "factory-task/demo/solo"])
        .stdout.trim();
      expect(branchTip.length).toBeGreaterThan(0);
      const pack = fs.readFileSync(
        path.join(goal.goalDir, "iterations/1/context-pack.md"),
        "utf8",
      );
      expect(pack).toContain("## Escalated task (standalone upscope)");
      expect(pack).toContain("- task: solo");
      expect(pack).toContain("- class: bigger (rewritten by this park)");
      expect(pack).toContain("- upscope: yes");
      expect(pack).toContain(
        "- summary: needs an architect: two services, not one",
      );
      expect(pack).toContain("- branch: factory-task/demo/solo");
      expect(pack).toContain(`- worktree: ${implementerWorktree}`);
      expect(pack).toContain(`- head: ${branchTip}`);
      expect(pack).toContain(`[architect/risk] ${concernText} (solo.txt)`);
    } finally {
      cleanupGoal(goal);
    }
  }, 90_000);
}

describe("standalone same-launch upscope", () => {
  registerSameLaunchUpscope();
});
