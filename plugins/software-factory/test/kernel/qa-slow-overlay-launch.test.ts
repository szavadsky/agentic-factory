import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import {
  FakeHarness,
  fakeTurnIdentity,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import {
  cleanup,
  implementerTurn,
  makeGoal,
  simpleTask,
  writePlan,
  writeTask,
} from "./e2e-helpers.js";
import { scriptKernelRoleFallbacks } from "./fake-defaults.js";
import { approver } from "./steer-helpers.js";
import { outcome } from "./test-env.js";
import { gatesYaml, launchWith, runYaml } from "./tester-helpers.js";
import { promptWithFolder } from "./launch-folder-helpers.js";

const SLOW_GATES = [
  "{ id: fast, command: 'true' }",
  "{ id: gate-slow-a, command: 'true', tier: slow, describe: 'alpha browser sweep' }",
  "{ id: gate-slow-b, command: 'true', tier: slow, describe: 'beta load profile' }",
];

/** Launches one implement-review task and returns the prompt QA was given. */
async function qaPromptUnder(mode: string): Promise<string> {
  const goal = makeGoal({
    runYaml: runYaml(mode),
    repoYaml: gatesYaml(...SLOW_GATES),
  });
  try {
    const harness = new FakeHarness({ id: "fake" });
    writePlan(goal.goalDir, "# Plan\n\n## alpha\nCreate alpha.txt.\n");
    harness.script((req, ctx) => {
      fs.appendFileSync(goal.planPath, "\n## architect edit\n", "utf8");
      ctx.writeOutcome(
        outcome({ summary: "planned alpha", decision: "continue" }),
      );
      return fakeTurnResult(req);
    });
    harness.script((req, ctx) => {
      writeTask(goal.goalDir, simpleTask("alpha", "alpha.txt"));
      ctx.writeOutcome(outcome({ summary: "filed alpha" }));
      return fakeTurnResult(req);
    });
    harness.script(implementerTurn("alpha.txt"), {
      when: (req) => fakeTurnIdentity(req).step === "implement",
    });
    harness.script(approver("approved"), {
      when: (req) => fakeTurnIdentity(req).step === "review",
    });
    scriptKernelRoleFallbacks(harness);
    await launchWith(goal, harness);
    const qa = harness.calls.filter(
      (call) => fakeTurnIdentity(call).step === "qa",
    );
    const first = qa[0];
    if (!first) throw new Error("the launch ran no QA turn");
    return promptWithFolder(first);
  } finally {
    cleanup(goal);
  }
}

describe("QA slow overlay reaches the launch's QA turn", () => {
  it("lists every slow gate's id and describe under steer", async () => {
    const prompt = await qaPromptUnder("steer");
    expect(prompt).toContain("- gate-slow-a — alpha browser sweep");
    expect(prompt).toContain("- gate-slow-b — beta load profile");
    expect(prompt).not.toContain("- fast —");
  }, 90_000);

  it("renders no overlay under off", async () => {
    const prompt = await qaPromptUnder("off");
    expect(prompt).not.toContain("alpha browser sweep");
    expect(prompt).not.toContain("beta load profile");
  }, 90_000);
});
