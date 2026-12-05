import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { loadConfigs, resolveGoalPaths } from "../../src/kernel/config.js";
import { runGoal } from "../../src/kernel/launch.js";
import { createArtifactStore } from "../../src/kernel/store-backend.js";
import { testPriceSource } from "../helpers/price-source.js";
import type { TmpRepo } from "../helpers/tmp-repo.js";
import { withKernelRoleFallbacks } from "./fake-defaults.js";
import {
  cleanupFlowRepo,
  goalCheckout,
  setupFlowRepo,
  twoPartyBarrier,
  whenTurn,
} from "./s2-helpers.js";
import { outcome } from "./test-env.js";

/** Creates a second goal beside the fixture's own, with the class `front` skips. */
function addGoal(repo: TmpRepo, goal: string): void {
  const dir = path.join(repo.dir, ".factory/artifacts", goal);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "intent.md"), `# Goal\n\n${goal}.\n`, "utf8");
  fs.writeFileSync(path.join(dir, "class.yaml"), "class: bigger\n", "utf8");
}

/**
 * The production sequence before a launch: `factory goal init` writes the
 * artifact-root ignore and the goal layout. Doing it up front keeps this test
 * about what two launches write, not about first-run setup.
 */
async function initGoalStore(repo: TmpRepo, goal: string): Promise<void> {
  const configs = loadConfigs(repo.dir);
  const paths = resolveGoalPaths(configs, repo.dir, goal);
  await createArtifactStore(paths, configs.process.taskTypes).ensureLayout();
}

/** The origin marker the goal branch keeps in its own worktree's git dir. */
function goalBaseMarker(repo: TmpRepo, goal: string): string {
  const checkout = goalCheckout(repo, goal);
  const gitDir = repo.git(["rev-parse", "--absolute-git-dir"], {
    cwd: checkout,
  }).stdout;
  return fs.readFileSync(path.join(gitDir, "factory-base"), "utf8");
}

/**
 * The shared checkout's state: HEAD (commit and tree), the raw and semantic
 * index, the working tree, and the repository config. `.git/config` is included
 * because a goal-branch origin record once landed there; two goals writing it
 * would race on the repository every launch shares.
 */
function checkoutState(repo: TmpRepo): Record<string, string> {
  return {
    indexBytes: fs
      .readFileSync(path.join(repo.dir, ".git/index"))
      .toString("base64"),
    branch: repo.git(["rev-parse", "--abbrev-ref", "HEAD"]).stdout,
    head: repo.git(["rev-parse", "HEAD"]).stdout,
    headTree: repo.git(["rev-parse", "HEAD^{tree}"]).stdout,
    index: repo.git(["ls-files", "--stage", "-z"]).stdout,
    worktree: repo.git(
      ["status", "--porcelain", "-z", "--untracked-files=all"],
      {
        env: { GIT_OPTIONAL_LOCKS: "0" },
      },
    ).stdout,
    config: repo.readFile(".git/config"),
  };
}

/** One architect turn that only ends the goal, holding the cross-goal barrier. */
function scriptDoneGoal(
  harness: FakeHarness,
  barrier: () => Promise<void>,
  seenCwds: string[],
): void {
  harness.script(
    async (req, ctx) => {
      seenCwds.push(req.cwd ?? "");
      await barrier();
      ctx.writeOutcome(outcome({ summary: "done", decision: "done" }));
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: "architect" }) },
  );
}

function launch(repo: TmpRepo, goal: string, harness: FakeHarness) {
  return runGoal({
    repo: repo.dir,
    goal,
    harnesses: { fake: harness },
    priceSource: testPriceSource(repo.dir),
  });
}

describe("two folder-backend goals on one repository", () => {
  it("run concurrently and leave the shared checkout's HEAD, index and tree unchanged", async () => {
    const { repo } = setupFlowRepo({
      goal: "alpha",
      classYaml: "class: bigger\n",
      artifacts: { backend: "folder" },
    });
    try {
      addGoal(repo, "beta");
      repo.writeFile("README.md", "# User edit\n");
      repo.writeFile("scratch.txt", "untracked user file\n");
      await initGoalStore(repo, "alpha");
      await initGoalStore(repo, "beta");

      // Both architect turns must be in flight together: a repository-wide
      // lock would deadlock the barrier instead of passing this test.
      const barrier = twoPartyBarrier();
      const seenCwds: string[] = [];
      const alphaHarness = withKernelRoleFallbacks(
        new FakeHarness({ id: "fake" }),
      );
      const betaHarness = withKernelRoleFallbacks(
        new FakeHarness({ id: "fake" }),
      );
      scriptDoneGoal(alphaHarness, barrier, seenCwds);
      scriptDoneGoal(betaHarness, barrier, seenCwds);

      const before = checkoutState(repo);
      const [alpha, beta] = await Promise.all([
        launch(repo, "alpha", alphaHarness),
        launch(repo, "beta", betaHarness),
      ]);
      expect(alpha.stop, alpha.cause ?? "").toBe("done");
      expect(beta.stop, beta.cause ?? "").toBe("done");

      // Each goal ran in its own worktree, and both turns overlapped there.
      expect(new Set(seenCwds)).toEqual(
        new Set([goalCheckout(repo, "alpha"), goalCheckout(repo, "beta")]),
      );
      expect(checkoutState(repo)).toEqual(before);
      // The goal's origin moved to its own worktree, not the shared config.
      expect(goalBaseMarker(repo, "alpha")).toBe("main\n");
      expect(goalBaseMarker(repo, "beta")).toBe("main\n");
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 120_000);
});
