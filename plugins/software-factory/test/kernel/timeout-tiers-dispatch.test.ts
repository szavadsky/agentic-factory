import { describe, expect, it } from "bun:test";
import { FakeHarness, fakeTurnIdentity } from "../../src/harness/fake/index.js";
import { DEFAULT_TIMEOUTS } from "../../src/kernel/types.js";
import { task } from "./helpers.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  runTaskSteps,
  scriptWork,
  setupFlowRepo,
  writeTask,
} from "./s2-helpers.js";

function runsStepTimeoutToHarness() {
  it("a step-level timeout reaches the harness for that step only", async () => {
    const { repo, goal } = setupFlowRepo({
      process: {
        flows: {
          "timeout-tiers-probe": {
            steps: [
              {
                id: "implement",
                prompt: "implementer",
                alias: "implementer",
                schema: "implement",
                unfinishedPrompt: "unfinished-turn",
                timeouts: { abortMs: 660_000 },
              },
              {
                id: "review",
                prompt: "reviewer",
                alias: "reviewer",
                review: true,
                changeRequests: 2,
                deliverable: "verdict",
              },
            ],
          },
        },
      },
    });
    try {
      const harness = new FakeHarness({ id: "fake" });
      scriptWork(harness);
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      const file = task("a", { flow: "timeout-tiers-probe" });
      await writeTask(runtime, file);

      await runTaskSteps(runtime, file, ["implement", "review"]);

      const byStep = new Map(
        harness.calls.map((req) => [fakeTurnIdentity(req).step, req] as const),
      );
      expect(byStep.get("implement")?.timeouts?.abortMs).toBe(660_000);
      expect(byStep.get("implement")?.timeouts?.responseMs).toBe(
        DEFAULT_TIMEOUTS.responseMs,
      );
      expect(byStep.get("implement")?.timeouts?.noProgressMs).toBe(
        DEFAULT_TIMEOUTS.noProgressMs,
      );
      expect(byStep.get("review")?.timeouts).toEqual(DEFAULT_TIMEOUTS);
    } finally {
      cleanupFlowRepo(repo);
    }
  });
}

describe("timeout tiers dispatch", () => {
  runsStepTimeoutToHarness();
});
