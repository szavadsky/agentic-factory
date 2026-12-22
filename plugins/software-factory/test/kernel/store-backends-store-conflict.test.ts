import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { statusGoal } from "../../src/cli/commands.js";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import {
  createArtifactStore,
  STORE_PICK_STEP,
} from "../../src/kernel/store-backend.js";
import {
  gitIn,
  makeBackendGoal,
  removeGoal,
  runFirstLaunch,
  tempGoalPaths,
} from "./backend-helpers.js";
import { expectLaunch } from "./e2e-helpers.js";
import { outcome } from "./test-env.js";

/** Two consecutive launches both start when a same-repo store commit conflicts. */
async function startsTwoLaunchesOverStoreConflict(): Promise<void> {
  const goal = await makeBackendGoal("same-repo");
  try {
    await runFirstLaunch(goal);
    const paths = tempGoalPaths(goal.repo);
    gitIn(paths.goalCheckout, ["rm", ".factory/artifacts/demo/plan.md"]);
    gitIn(paths.goalCheckout, ["commit", "-m", "remove plan on branch"]);

    const store = createArtifactStore(paths, {});
    await store.writeFile("plan.md", "# Plan\n\nconflicting store write\n");
    const conflictingSha = goal.repo.git(["rev-parse", "HEAD"]).stdout.trim();

    const first = new FakeHarness({ id: "fake" });
    first.script((req, ctx) => {
      fs.appendFileSync(
        path.join(goal.goalDir, "iterations/2/digest.md"),
        "\n## Loops\n- none\n",
        "utf8",
      );
      ctx.writeOutcome(outcome({ summary: "digest written" }));
      return fakeTurnResult(req);
    });
    first.script((req, ctx) => {
      ctx.writeOutcome(
        outcome({ summary: "still open", decision: "continue" }),
      );
      return fakeTurnResult(req);
    });
    await expectLaunch(3, goal.repo, first);

    const afterFirst = (await store.listRecords()).filter(
      (r) => r.step === STORE_PICK_STEP,
    );
    expect(afterFirst).toHaveLength(1);
    expect(afterFirst[0]?.ok).toBe(false);
    expect(afterFirst[0]?.commit).toBe(conflictingSha);
    expect(afterFirst[0]?.cause?.kind).toBe("conflict");
    expect(afterFirst[0]?.cause?.detail).toContain("plan.md");
    expect(goal.repo.git(["rev-list", "HEAD"]).stdout).toContain(
      conflictingSha,
    );
    expect(gitIn(paths.goalCheckout, ["status", "--porcelain"])).toBe("");

    const second = new FakeHarness({ id: "fake" });
    second.script((req, ctx) => {
      fs.appendFileSync(
        path.join(goal.goalDir, "iterations/3/digest.md"),
        "\n## Loops\n- none\n",
        "utf8",
      );
      ctx.writeOutcome(outcome({ summary: "digest written" }));
      return fakeTurnResult(req);
    });
    second.script((req, ctx) => {
      ctx.writeOutcome(outcome({ summary: "goal met", decision: "done" }));
      return fakeTurnResult(req);
    });
    await expectLaunch(0, goal.repo, second);

    const afterSecond = (await store.listRecords()).filter(
      (r) => r.step === STORE_PICK_STEP,
    );
    expect(afterSecond).toHaveLength(1);
    expect(goal.repo.git(["rev-list", "HEAD"]).stdout).toContain(
      conflictingSha,
    );
    expect(gitIn(paths.goalCheckout, ["status", "--porcelain"])).toBe("");
    expect((await statusGoal(goal.repo.dir, "demo")).state.goal).toBe("done");
  } finally {
    removeGoal(goal);
  }
}

describe("KERNEL0 scenario over every artifact backend", () => {
  describe("same-repo landing", () => {
    // Three full launches, ~800 git processes: 65 s at load 10, 200 s at load 29.
    it.skipIf(process.platform === "win32")(
      "starts two consecutive launches when a store commit conflicts and keeps it for repair",
      () => startsTwoLaunchesOverStoreConflict(),
      300_000,
    );
  });
});
