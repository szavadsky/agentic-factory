import { describe, expect, it } from "bun:test";
import { createArtifactStore } from "../../src/kernel/store-backend.js";
import {
  branchFiles,
  makeBackendGoal,
  removeGoal,
  runClosingLaunch,
  runFirstLaunch,
  tempGoalPaths,
} from "./backend-helpers.js";

/** An operator artifact write lands before the next launch follows base. */
async function relaunchesOverOperatorEdit(): Promise<void> {
  const goal = await makeBackendGoal("same-repo");
  try {
    await runFirstLaunch(goal);
    const store = createArtifactStore(tempGoalPaths(goal.repo), {});
    await store.writeFile("plan.md", "Edited by an operator.\n");
    await runClosingLaunch(goal);
    expect(
      goal.repo
        .git(["show", "factory/demo:.factory/artifacts/demo/plan.md"])
        .stdout.trim(),
    ).toBe("Edited by an operator.");
    expect(branchFiles(goal.repo, "factory/demo")).toContain(
      ".factory/artifacts/demo/tasks/alpha.md",
    );
  } finally {
    removeGoal(goal);
  }
}

describe("KERNEL0 scenario over every artifact backend", () => {
  describe("same-repo landing", () => {
    // Two full launches: over 60 s on a loaded host.
    it(
      "relaunches over an artifact changed after the first launch",
      () => relaunchesOverOperatorEdit(),
      300_000,
    );
  });
});
