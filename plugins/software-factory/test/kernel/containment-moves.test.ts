import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { FakeHarness } from "../../src/harness/fake/index.js";
import {
  containmentSnapshot,
  containmentViolation,
  ensureTaskWorktree,
} from "../../src/kernel/worktree.js";
import { task } from "./helpers.js";
import {
  cleanupFlowRepo,
  goalCheckout,
  makeRuntime,
  setupFlowRepo,
  writeTask,
} from "./s2-helpers.js";

function registerSandboxMainCheckoutRegression(): void {
  it("skips the main-checkout check when a sandbox is configured", async () => {
    const { repo, goal } = setupFlowRepo();
    try {
      const harness = new FakeHarness({ id: "fake" });
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      const file = task("alpha");
      await writeTask(runtime, file);
      const ensured = await ensureTaskWorktree(runtime, file);
      const snapshot = await containmentSnapshot(runtime, ensured.path);

      repo.writeFile("operator.txt", "operator\n");
      repo.commit("operator edit");

      runtime.configs.run.sandbox = { binary: "fake-sandbox", args: [] };

      expect(
        await containmentViolation(
          runtime,
          ensured.path,
          ensured.branch,
          snapshot,
        ),
      ).toBeUndefined();
      expect(
        (await runtime.store.listRecords()).filter(
          (r) => r.step === "containment",
        ),
      ).toHaveLength(0);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);
}

function registerBoundaryMoveRegression(): void {
  it("does not fail a boundary turn on an operator goal-branch move and notes it once", async () => {
    const { repo, goal } = setupFlowRepo();
    try {
      const harness = new FakeHarness({ id: "fake" });
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      const file = task("alpha");
      await writeTask(runtime, file);
      await ensureTaskWorktree(runtime, file);
      const checkout = goalCheckout(repo, goal);
      const snapshot = await containmentSnapshot(
        runtime,
        runtime.paths.goalCheckout,
      );
      repo.git(["commit", "--allow-empty", "-m", "operator promotion"], {
        cwd: checkout,
      });
      const promotedSha = repo
        .git(["rev-parse", "HEAD"], { cwd: checkout })
        .stdout.trim();

      expect(
        await containmentViolation(
          runtime,
          runtime.paths.goalCheckout,
          runtime.paths.integrationBranch,
          snapshot,
          { mode: "boundary" },
        ),
      ).toBeUndefined();
      const incidents = (await runtime.store.listRecords()).filter(
        (r) => r.step === "containment",
      );
      expect(incidents).toHaveLength(1);
      expect(incidents[0]!.slug).toBeUndefined();
      expect(incidents[0]!.cause?.kind).toBe("outside-change");
      expect(incidents[0]!.cause?.detail).toContain(checkout);
      expect(incidents[0]!.cause?.detail).toContain(promotedSha.slice(0, 10));

      expect(
        await containmentViolation(
          runtime,
          runtime.paths.goalCheckout,
          runtime.paths.integrationBranch,
          snapshot,
          { mode: "boundary" },
        ),
      ).toBeUndefined();
      expect(
        (await runtime.store.listRecords()).filter(
          (r) => r.step === "containment",
        ),
      ).toHaveLength(1);

      const snapshot2 = await containmentSnapshot(
        runtime,
        runtime.paths.goalCheckout,
      );
      fs.writeFileSync(path.join(checkout, "rogue.txt"), "rogue\n", "utf8");
      const boundaryBreach = await containmentViolation(
        runtime,
        runtime.paths.goalCheckout,
        runtime.paths.integrationBranch,
        snapshot2,
        { mode: "boundary" },
      );
      expect(boundaryBreach).toContain("files changed outside the worktree");
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);
}

describe("containment outside moves", () => {
  registerSandboxMainCheckoutRegression();
  registerBoundaryMoveRegression();
});
