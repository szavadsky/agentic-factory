import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { commitAll } from "../../src/core/git/commit.js";
import { fakeTurnResult } from "../../src/harness/fake/index.js";
import { cleanGoal } from "../../src/kernel/clean.js";
import { loadConfigs, resolveGoalRepos } from "../../src/kernel/config.js";
import { executeTaskAction } from "../../src/kernel/flow.js";
import { squashTaskBranches } from "../../src/kernel/integrate/landing.js";
import { refMove } from "../../src/kernel/integrate/merge.js";
import { scriptMeta } from "../../src/kernel/record.js";
import { recoverLaunch } from "../../src/kernel/recovery.js";
import type { TaskFile } from "../../src/kernel/types.js";
import {
  ensureTaskWorktree,
  mergeScratchRoot,
  resetMergeScratch,
  taskBranchName,
  taskWorktreesRoot,
} from "../../src/kernel/worktree.js";
import { taskTreeSeam } from "../../src/kernel/worktree/backend.js";
import { outcome } from "./e2e-helpers.js";
import { task } from "./helpers.js";
import {
  type BackendFixture,
  buildFixture,
  cleanupFixture,
  GOAL,
  hasBranch,
  LAYOUTS,
  verifyBaseFollow,
  verifySetupAndGoalRefs,
  withPreparedRuntime,
} from "./multirepo-backend-real-e2e-helpers.js";
import {
  branchTips,
  commitOnBranch,
  commitWorktree,
  gateLines,
  headOf,
  seedApprovedReview,
  taskStateOf,
} from "./multirepo-landing-helpers.js";

/** Phase 3: task-tree create, list, crash leftovers sweep, and grove home isolation. */
async function verifyTaskTreesAndCrashSweep(
  fixture: BackendFixture,
): Promise<{ alphaFile: TaskFile; alphaPaths: string[] }> {
  const alphaFile = task("alpha");
  let alphaPaths: string[] = [];
  let crashedPaths: string[] = [];
  await withPreparedRuntime(fixture, async (runtime) => {
    await runtime.store.writeTask(alphaFile);
    const alphaTree = await ensureTaskWorktree(runtime, alphaFile);
    expect(alphaTree.error).toBeUndefined();
    expect(alphaTree.repos).toHaveLength(fixture.projects.length);
    alphaPaths = alphaTree.repos.map((entry) => entry.path);

    if (fixture.spec.layout === "grove") {
      const groveHome = path.join(
        runtime.paths.worktreeRoot,
        ".factory-runtime",
        "grove",
        GOAL,
      );
      expect(fs.existsSync(path.join(groveHome, ".grove/config.toml"))).toBe(
        true,
      );
      expect(
        groveHome.startsWith(`${path.resolve(fixture.root)}${path.sep}`),
      ).toBe(true);
      expect(
        fs.existsSync(path.join(os.homedir(), ".grove", "workspaces", "alpha")),
      ).toBe(false);

      // A stale directory left by a killed `gw create` clears on retry.
      const ghostFile = task("ghost", { flow: "just-implement" });
      await runtime.store.writeTask(ghostFile);
      const ghostRoot = taskWorktreesRoot(runtime, "ghost");
      fs.mkdirSync(path.join(ghostRoot, "app"), { recursive: true });
      fs.writeFileSync(path.join(ghostRoot, "app", "leftover.txt"), "stale\n");
      const ghostTree = await ensureTaskWorktree(runtime, ghostFile);
      expect(ghostTree.error).toBeUndefined();
      await runtime.store.records.append(
        {
          iteration: 1,
          step: "cancel",
          round: 1,
          actor: "script",
          slug: "ghost",
        },
        { ok: true },
      );
    }

    const seam = taskTreeSeam(runtime);
    if (seam) {
      const listed = await seam.backend.listTaskTrees(seam.ctx);
      expect(listed.map((tree) => tree.slug)).toContain("alpha");
    }

    // Simulate a crashed launch that landed `crashed` and left its tree + merge scratch.
    const crashedFile = task("crashed");
    await seedApprovedReview(runtime, crashedFile);
    const crashedTree = await ensureTaskWorktree(runtime, crashedFile);
    expect(crashedTree.error).toBeUndefined();
    crashedPaths = crashedTree.repos.map((entry) => entry.path);
    await runtime.store.records.append(
      {
        iteration: 1,
        step: "merge",
        round: 1,
        actor: "script",
        slug: "crashed",
      },
      { ok: true },
    );
    await resetMergeScratch(
      runtime,
      headOf(fixture.app, runtime.paths.integrationBranch),
    );
  });

  await withPreparedRuntime(fixture, async (runtime) => {
    await recoverLaunch(runtime);
    for (const dir of crashedPaths) expect(fs.existsSync(dir)).toBe(false);
    expect(fs.existsSync(taskWorktreesRoot(runtime, "ghost"))).toBe(false);
    expect(fs.existsSync(mergeScratchRoot(runtime))).toBe(false);
    for (const dir of alphaPaths) expect(fs.existsSync(dir)).toBe(true);
    for (const repo of fixture.projects) {
      expect(hasBranch(repo, taskBranchName(runtime, "crashed"))).toBe(true);
    }
    const seam = taskTreeSeam(runtime);
    if (seam) {
      const slugs = (await seam.backend.listTaskTrees(seam.ctx)).map(
        (tree) => tree.slug,
      );
      expect(slugs).toEqual(["alpha"]);
    }
  });
  return { alphaFile, alphaPaths };
}

/** Phase 4 & 5: per-repo sync (with sibling conflict) and combined-tree gates. */
async function verifySyncAndCombinedGates(
  fixture: BackendFixture,
  alphaFile: TaskFile,
): Promise<void> {
  await withPreparedRuntime(fixture, async (runtime) => {
    const ensured = await ensureTaskWorktree(runtime, alphaFile);
    expect(ensured.error).toBeUndefined();
    const isMulti = fixture.projects.length > 1;

    const changeCount = isMulti ? 2 : 1;
    for (let index = 0; index < changeCount; index++) {
      await commitWorktree(
        runtime.repos[index]!,
        fixture.projects[index]!,
        ensured.repos[index]!.path,
        `alpha-${index}.txt`,
        `alpha ${index}\n`,
        `alpha work ${index}`,
      );
    }

    fs.writeFileSync(
      path.join(runtime.paths.goalCheckout, "sync-clean.txt"),
      "clean\n",
      "utf8",
    );
    await commitAll(runtime.repo, runtime.paths.goalCheckout, "clean primary");
    if (isMulti) {
      commitOnBranch(
        fixture.projects[2]!,
        runtime.paths.integrationBranch,
        "sync-backend.txt",
        "clean\n",
        "clean backend",
      );
    }
    await executeTaskAction(
      runtime,
      alphaFile,
      { kind: "checks", slug: "alpha" },
      1,
      await taskStateOf(runtime, "alpha"),
    );
    expect(
      fs.existsSync(path.join(ensured.repos[0]!.path, "sync-clean.txt")),
    ).toBe(true);
    if (isMulti) {
      expect(
        fs.existsSync(path.join(ensured.repos[2]!.path, "sync-backend.txt")),
      ).toBe(true);
    }
    expect(gateLines(fixture.probe)).toContain(ensured.combinedPath);

    // Sync conflict: sibling lib for multi-repo, primary app for single-repo git.
    const conflictIdx = isMulti ? 1 : 0;
    const conflictWt = ensured.repos[conflictIdx]!.path;
    await commitWorktree(
      runtime.repos[conflictIdx]!,
      fixture.projects[conflictIdx]!,
      conflictWt,
      "clash.txt",
      "task side\n",
      "task clash",
    );
    commitOnBranch(
      fixture.projects[conflictIdx]!,
      runtime.paths.integrationBranch,
      "clash.txt",
      "goal side\n",
      "goal clash",
    );
    if (isMulti) {
      fs.writeFileSync(
        path.join(runtime.paths.goalCheckout, "sync-alongside.txt"),
        "ok\n",
        "utf8",
      );
      await commitAll(
        runtime.repo,
        runtime.paths.goalCheckout,
        "primary clean advance",
      );
    }

    await executeTaskAction(
      runtime,
      alphaFile,
      { kind: "checks", slug: "alpha" },
      1,
      await taskStateOf(runtime, "alpha"),
    );
    const syncRecord = (await runtime.store.listRecords())
      .filter((r) => r.slug === "alpha" && r.step === "sync")
      .at(-1);
    expect(syncRecord?.ok).toBe(false);
    expect(syncRecord?.cause?.kind).toBe("base-conflict");
    const expectedConflictPath = isMulti
      ? `${path.basename(fixture.projects[conflictIdx]!.dir)}/clash.txt`
      : "clash.txt";
    expect(syncRecord?.cause?.detail).toContain(expectedConflictPath);
    if (isMulti) {
      expect(
        fs.existsSync(path.join(ensured.repos[0]!.path, "sync-alongside.txt")),
      ).toBe(true);
    }

    // Resolve the conflict through a flow implement turn and approve via review turn.
    fixture.harness.script((req, ctx) => {
      fs.writeFileSync(
        path.join(conflictWt, "clash.txt"),
        "resolved\n",
        "utf8",
      );
      ctx.writeOutcome(outcome({ summary: "resolved sync conflict" }));
      return fakeTurnResult(req);
    });
    const implState = await taskStateOf(runtime, "alpha");
    await executeTaskAction(
      runtime,
      alphaFile,
      {
        kind: "step",
        slug: "alpha",
        step: "implement",
        round: implState.round,
      },
      1,
      implState,
    );
    expect(
      fixture.projects[conflictIdx]!.git(
        ["rev-parse", "--verify", "--quiet", "MERGE_HEAD"],
        { cwd: conflictWt, allowFail: true },
      ).code,
    ).not.toBe(0);

    fixture.harness.script((req, ctx) => {
      ctx.writeOutcome(
        outcome({ summary: "alpha approved", verdict: "approve" }),
      );
      return fakeTurnResult(req);
    });
    const reviewState = await taskStateOf(runtime, "alpha");
    await executeTaskAction(
      runtime,
      alphaFile,
      { kind: "step", slug: "alpha", step: "review", round: reviewState.round },
      1,
      reviewState,
    );
  });
}

/** Phase 6: all-or-none landing, rollback on concurrent move/crash, then clean land. */
async function verifyLandingAndRollback(
  fixture: BackendFixture,
  alphaFile: TaskFile,
): Promise<void> {
  await withPreparedRuntime(fixture, async (runtime) => {
    const branch = runtime.paths.integrationBranch;
    const isMulti = fixture.projects.length > 1;
    const beforeHeads = fixture.projects.map((repo) => headOf(repo, branch));
    const taskBranch = taskBranchName(runtime, "alpha");
    const tips = branchTips(fixture.projects, taskBranch);

    if (isMulti) {
      const sibling = fixture.projects[1]!;
      const outside = commitOnBranch(
        sibling,
        branch,
        "outside.txt",
        "outside\n",
        "outside commit",
      );
      const oldLib = beforeHeads[1]!;
      sibling.git(["update-ref", `refs/heads/${branch}`, oldLib]);
      const siblingRepo = runtime.repos[1]!;
      const runExclusive = siblingRepo.writeLock.runExclusive.bind(
        siblingRepo.writeLock,
      );
      let armed = true;
      siblingRepo.writeLock.runExclusive = async (fn) => {
        if (armed) {
          armed = false;
          sibling.git(["update-ref", `refs/heads/${branch}`, outside, oldLib]);
        }
        return runExclusive(fn);
      };

      await executeTaskAction(
        runtime,
        alphaFile,
        { kind: "merge", slug: "alpha" },
        1,
        await taskStateOf(runtime, "alpha"),
      );
      siblingRepo.writeLock.runExclusive = runExclusive;

      expect(headOf(fixture.app, branch)).toBe(beforeHeads[0]!);
      expect(
        fixture.app
          .git(["rev-parse", "HEAD"], { cwd: runtime.paths.goalCheckout })
          .stdout.trim(),
      ).toBe(beforeHeads[0]!);
      expect(headOf(sibling, branch)).toBe(outside);
      const rolled = (await runtime.store.listRecords())
        .filter((r) => r.slug === "alpha" && r.step === "merge")
        .at(-1);
      expect(rolled?.ok).toBe(false);
      expect(rolled?.cause?.kind).toBe("integration-moved");
      expect(rolled?.refMoves).toEqual([]);
      expect(branchTips(fixture.projects, taskBranch)).toEqual(tips);
    } else {
      const plan = await squashTaskBranches(runtime, alphaFile, 1, 1);
      expect(plan).toBeDefined();
      const turn = await runtime.store.startRecord({
        ...scriptMeta(1, "merge", { slug: "alpha", round: 1 }),
        commit: plan!.commit,
        refMoves: plan!.refMoves,
      });
      await runtime.store.records.close(path.basename(turn.dir), {
        stop: { kind: "infra", cause: "crash" },
        ok: false,
      });
      await refMove(runtime, beforeHeads[0]!, beforeHeads[0]!);
      await executeTaskAction(
        runtime,
        alphaFile,
        { kind: "merge", slug: "alpha" },
        1,
        await taskStateOf(runtime, "alpha"),
      );
      expect(headOf(fixture.app, branch)).toBe(beforeHeads[0]!);
      commitOnBranch(
        fixture.app,
        branch,
        "concurrent.txt",
        "concurrent\n",
        "concurrent head",
      );
    }

    const headsBeforeLand = fixture.projects.map((repo) =>
      headOf(repo, branch),
    );
    await executeTaskAction(
      runtime,
      alphaFile,
      { kind: "merge", slug: "alpha" },
      1,
      await taskStateOf(runtime, "alpha"),
    );
    expect(gateLines(fixture.probe)).toContain(mergeScratchRoot(runtime));
    const landed = (await runtime.store.listRecords())
      .filter((r) => r.slug === "alpha" && r.step === "merge" && r.ok === true)
      .at(-1);
    expect(landed).toBeDefined();
    expect(headOf(fixture.app, branch)).not.toBe(headsBeforeLand[0]!);
    if (isMulti) {
      expect(headOf(fixture.projects[1]!, branch)).not.toBe(
        headsBeforeLand[1]!,
      );
      expect(headOf(fixture.projects[2]!, branch)).toBe(headsBeforeLand[2]!);
      expect(landed?.refMoves).toHaveLength(2);
    } else {
      expect(landed?.refMoves).toHaveLength(1);
    }
    expect(branchTips(fixture.projects, taskBranch)).toEqual(tips);
  });
}

/** Phase 7: cleanGoal removes terminal trees, scratches, and temp files, keeping task branches. */
async function verifyCleanup(
  fixture: BackendFixture,
  alphaPaths: readonly string[],
): Promise<void> {
  const configs = loadConfigs(fixture.app.dir);
  const { paths } = resolveGoalRepos(configs, fixture.app.dir, GOAL);
  const tmpLeftover = path.join(paths.goalDir, "plan.md.tmp.123.abc");
  fs.writeFileSync(tmpLeftover, "leftover\n", "utf8");

  const cleaned = await cleanGoal(fixture.app.dir, GOAL);
  expect(cleaned.tempFiles).toContain("plan.md.tmp.123.abc");
  expect(fs.existsSync(tmpLeftover)).toBe(false);
  for (const dir of alphaPaths) expect(fs.existsSync(dir)).toBe(false);
  expect(fs.existsSync(mergeScratchRoot({ paths }))).toBe(false);
  for (const repo of fixture.projects) {
    expect(hasBranch(repo, taskBranchName({ paths }, "alpha"))).toBe(true);
  }
}

describe("real backend end-to-end across git, repo-xml and grove", () => {
  it.each(LAYOUTS)(
    "drives every backend operation through kernel entry points for $layout",
    async (spec) => {
      const fixture = buildFixture(spec);
      try {
        await verifySetupAndGoalRefs(fixture);
        await verifyBaseFollow(fixture);
        const { alphaFile, alphaPaths } =
          await verifyTaskTreesAndCrashSweep(fixture);
        await verifySyncAndCombinedGates(fixture, alphaFile);
        await verifyLandingAndRollback(fixture, alphaFile);
        await verifyCleanup(fixture, alphaPaths);
      } finally {
        cleanupFixture(fixture);
      }
    },
    180_000,
  );
});
