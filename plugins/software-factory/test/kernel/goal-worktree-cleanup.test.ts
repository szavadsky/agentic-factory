import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { canonicalPath } from "../../src/core/fs.js";
import { LaunchBaseline } from "../../src/kernel/agent/launch-baseline.js";
import type { KernelRuntime } from "../../src/kernel/types.js";
import {
  isGoalBranchLanded,
  pruneLandedAndLeftoverGoalWorktrees,
  removeLandedGoalWorktrees,
} from "../../src/kernel/worktree.js";
import { makeTmp } from "../helpers/tmp.js";
import type { TmpRepo } from "../helpers/tmp-repo.js";
import {
  addGoal,
  cleanupFlowRepo,
  goalCheckout,
  makeRuntime,
  setupFlowRepo,
} from "./s2-helpers.js";

function commitIn(
  repo: TmpRepo,
  wt: string,
  file: string,
  content: string,
  message: string,
): void {
  fs.writeFileSync(path.join(wt, file), content, "utf8");
  repo.git(["add", file], { cwd: wt });
  repo.git(["commit", "-m", message], { cwd: wt });
}

/** Startup (`makeRuntime` runs `prepareIntegrationCheckout`) under log capture. */
async function capturedStartup(
  repo: TmpRepo,
  goal: string,
): Promise<{ runtime: KernelRuntime; out: string }> {
  const lines: string[] = [];
  const original = console.log;
  console.log = (...parts: unknown[]) => {
    lines.push(parts.map(String).join(" "));
  };
  try {
    const runtime = await makeRuntime(repo, goal, {});
    return { runtime, out: lines.join("\n") };
  } finally {
    console.log = original;
  }
}

function startupNeverDeletesRoots(): void {
  it("startup never deletes kernel roots under the worktree root", async () => {
    const { repo } = setupFlowRepo({ goal: "live" });
    try {
      const base = await makeRuntime(repo, "live", {});
      const wt = makeTmp("factory-sheltered-wt-");
      try {
        const artifactRoot = path.join(wt, "artifacts");
        fs.mkdirSync(path.join(artifactRoot, "demo"), { recursive: true });
        fs.mkdirSync(path.join(wt, "sessions-custom", "repoid"), {
          recursive: true,
        });
        const paths = {
          ...base.paths,
          worktreeRoot: wt,
          sessionsDir: path.join(wt, "sessions-custom", "repoid"),
          recordsRoot: path.join(wt, ".records"),
          goalDir: path.join(artifactRoot, "demo"),
          recordsDir: path.join(wt, ".records", "demo"),
          goalCheckout: path.join(wt, "demo"),
          integrationBranch: "factory/demo",
          artifacts: { ...base.paths.artifacts, root: artifactRoot },
        };
        const runtime: KernelRuntime = { ...base, paths, repoPaths: [paths] };
        const removed = await pruneLandedAndLeftoverGoalWorktrees(runtime);
        expect(fs.existsSync(artifactRoot)).toBe(true);
        expect(fs.existsSync(path.join(wt, "sessions-custom"))).toBe(true);
        expect(removed).toEqual([]);
      } finally {
        fs.rmSync(wt, { recursive: true, force: true });
      }
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 90_000);
}

describe("landed goals drop their worktrees", () => {
  it.skipIf(process.platform === "win32")(
    "startup drops a landed goal's worktrees while a live goal's remain",
    async () => {
      const { repo } = setupFlowRepo({ goal: "live" });
      try {
        addGoal(repo, "landed");
        const liveCheckout = goalCheckout(repo, "live");
        const landedCheckout = goalCheckout(repo, "landed");
        const root = path.dirname(liveCheckout);
        const liveTask = path.join(root, "live-tasks", "alpha");
        const landedTask = path.join(root, "landed-tasks", "alpha");
        const landedMerge = path.join(root, "landed-merge");
        repo.createWorktree("factory/live", liveCheckout);
        repo.createWorktree("factory/landed", landedCheckout);
        repo.createWorktree("factory-task/live/alpha", liveTask);
        repo.createWorktree("factory-task/landed/alpha", landedTask);
        repo.git(["worktree", "add", "--detach", landedMerge, "HEAD"]);
        commitIn(repo, liveCheckout, "live.txt", "live\n", "live work");
        commitIn(repo, landedCheckout, "landed.txt", "landed\n", "landed work");
        repo.git(["merge", "--no-ff", "factory/landed", "-m", "land landed"]);

        expect(
          await isGoalBranchLanded(repo.dir, "factory/landed", "main"),
        ).toBe(true);
        expect(await isGoalBranchLanded(repo.dir, "factory/live", "main")).toBe(
          false,
        );

        const { out } = await capturedStartup(repo, "live");
        for (const wt of [landedCheckout, landedTask, landedMerge].map(
          canonicalPath,
        )) {
          expect(fs.existsSync(wt)).toBe(false);
          expect(out).toContain(`removed worktree: ${wt}`);
        }
        for (const wt of [liveCheckout, liveTask].map(canonicalPath)) {
          expect(fs.existsSync(wt)).toBe(true);
          expect(out).not.toContain(wt);
        }
      } finally {
        cleanupFlowRepo(repo);
      }
    },
    90_000,
  );

  it.skipIf(process.platform === "win32")(
    "startup prunes only unregistered leftovers and keeps live, queued and registered orphans",
    async () => {
      const { repo } = setupFlowRepo({ goal: "live" });
      try {
        addGoal(repo, "queued");
        const liveCheckout = goalCheckout(repo, "live");
        const root = path.dirname(liveCheckout);
        repo.createWorktree("factory/live", liveCheckout);

        const orphan = path.join(root, "orphan-goal");
        const orphanTasks = path.join(root, "orphan2-tasks");
        const queuedDir = path.join(root, "queued");
        const liveStale = path.join(root, "live-tasks", "stale-slug");
        const orphanReg = path.join(root, "orphan-reg");
        for (const dir of [orphan, orphanTasks, queuedDir, liveStale])
          fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(orphan, "file.txt"), "orphan\n");
        repo.createWorktree("factory/orphan-reg", orphanReg);

        const { out } = await capturedStartup(repo, "live");
        for (const dir of [orphan, orphanTasks].map(canonicalPath)) {
          expect(fs.existsSync(dir)).toBe(false);
          expect(out).toContain(`pruned leftover worktree: ${dir}`);
        }
        for (const dir of [queuedDir, liveStale, liveCheckout, orphanReg].map(
          canonicalPath,
        )) {
          expect(fs.existsSync(dir)).toBe(true);
          expect(out).not.toContain(dir);
        }
      } finally {
        cleanupFlowRepo(repo);
      }
    },
    90_000,
  );

  it.skipIf(process.platform === "win32")(
    "per-goal landed removal drops the landed goal and keeps the live one",
    async () => {
      const { repo } = setupFlowRepo({ goal: "live" });
      try {
        addGoal(repo, "landed");
        const liveCheckout = goalCheckout(repo, "live");
        const landedCheckout = goalCheckout(repo, "landed");
        const root = path.dirname(liveCheckout);
        const liveTask = path.join(root, "live-tasks", "alpha");
        const landedTask = path.join(root, "landed-tasks", "alpha");
        repo.createWorktree("factory/live", liveCheckout);
        repo.createWorktree("factory/landed", landedCheckout);
        repo.createWorktree("factory-task/live/alpha", liveTask);
        repo.createWorktree("factory-task/landed/alpha", landedTask);
        // Startup before landing: nothing is landed, nothing goes.
        const runtime = await makeRuntime(repo, "live", {});
        // One goal-level owner's baseline per goal.
        const baselineOf = (goal: string) => {
          const recordsDir = path.join(runtime.paths.recordsRoot, goal);
          new LaunchBaseline({
            recordsDir,
            identity: { kind: "architect", goal, owner: "main" },
            key: "architect",
            folderPath: recordsDir,
            step: "architect",
            vars: { plan_path: path.join(repo.dir, "README.md") },
          }).onDelivered();
          return path.join(
            recordsDir,
            "launch-baselines",
            "goal",
            "architect.json",
          );
        };
        const liveBaseline = baselineOf("live");
        const landedBaseline = baselineOf("landed");
        expect(fs.existsSync(landedCheckout)).toBe(true);

        commitIn(repo, liveCheckout, "live.txt", "live\n", "live work");
        commitIn(repo, landedCheckout, "landed.txt", "landed\n", "landed work");
        repo.git(["merge", "--no-ff", "factory/landed", "-m", "land landed"]);

        expect(await removeLandedGoalWorktrees(runtime, "live")).toEqual({
          removed: [],
          kept: [],
        });
        expect(fs.existsSync(liveCheckout)).toBe(true);
        expect(fs.existsSync(liveBaseline)).toBe(true);
        expect(fs.existsSync(liveTask)).toBe(true);
        const landed = await removeLandedGoalWorktrees(runtime, "landed");
        for (const wt of [landedCheckout, landedTask].map(canonicalPath)) {
          expect(fs.existsSync(wt)).toBe(false);
          expect(landed.removed).toContain(wt);
        }
        expect(fs.existsSync(landedBaseline)).toBe(false);
        expect(fs.existsSync(liveBaseline)).toBe(true);
      } finally {
        cleanupFlowRepo(repo);
      }
    },
    90_000,
  );

  it.skipIf(process.platform === "win32")(
    "a squash landing with the local branch retained reads as landed; clean worktrees go, dirty ones stay",
    async () => {
      const { repo } = setupFlowRepo({ goal: "live" });
      try {
        addGoal(repo, "squashed");
        addGoal(repo, "dirty");
        addGoal(repo, "fresh");
        const liveCheckout = goalCheckout(repo, "live");
        const root = path.dirname(liveCheckout);
        repo.createWorktree("factory/live", liveCheckout);
        const squashedCheckout = goalCheckout(repo, "squashed");
        const squashedTask = path.join(root, "squashed-tasks", "alpha");
        const dirtyCheckout = goalCheckout(repo, "dirty");
        const dirtyTask = path.join(root, "dirty-tasks", "alpha");
        const dirtyTaskClean = path.join(root, "dirty-tasks", "beta");
        const freshCheckout = goalCheckout(repo, "fresh");
        repo.createWorktree("factory/squashed", squashedCheckout);
        repo.createWorktree("factory-task/squashed/alpha", squashedTask);
        repo.createWorktree("factory/dirty", dirtyCheckout);
        repo.createWorktree("factory-task/dirty/alpha", dirtyTask);
        repo.createWorktree("factory-task/dirty/beta", dirtyTaskClean);
        commitIn(repo, squashedCheckout, "sq.txt", "sq\n", "squashed work");
        commitIn(repo, dirtyCheckout, "dirty.txt", "dirty\n", "dirty work");
        repo.git(["merge", "--squash", "factory/squashed"]);
        repo.git(["commit", "-m", "squash squashed"]);
        repo.git(["merge", "--squash", "factory/dirty"]);
        repo.git(["commit", "-m", "squash dirty"]);
        fs.writeFileSync(path.join(dirtyTask, "wip.txt"), "wip\n");
        // Created at main's tip: equal tips stay not-landed.
        repo.createWorktree("factory/fresh", freshCheckout);

        expect(
          await isGoalBranchLanded(repo.dir, "factory/squashed", "main"),
        ).toBe(true);
        expect(
          await isGoalBranchLanded(repo.dir, "factory/fresh", "main"),
        ).toBe(false);

        const { out } = await capturedStartup(repo, "live");
        for (const wt of [squashedCheckout, squashedTask].map(canonicalPath)) {
          expect(fs.existsSync(wt)).toBe(false);
          expect(out).toContain(`removed worktree: ${wt}`);
        }
        // A dirty task checkout stays; its clean sibling slug and the clean goal checkout go.
        expect(fs.existsSync(canonicalPath(dirtyTask))).toBe(true);
        expect(fs.existsSync(canonicalPath(dirtyTaskClean))).toBe(false);
        expect(fs.existsSync(canonicalPath(dirtyCheckout))).toBe(false);
        expect(out).toContain(
          `kept worktree: ${canonicalPath(dirtyTask)} (uncommitted work)`,
        );
        // Equal tip stays not-landed.
        expect(fs.existsSync(canonicalPath(freshCheckout))).toBe(true);
      } finally {
        cleanupFlowRepo(repo);
      }
    },
    90_000,
  );

  it.skipIf(process.platform === "win32")(
    "a multi-commit squash landed before main advanced reads as landed; genuinely unlanded changes stay",
    async () => {
      const { repo } = setupFlowRepo({ goal: "live" });
      try {
        addGoal(repo, "multi");
        addGoal(repo, "partial");
        const liveCheckout = goalCheckout(repo, "live");
        const root = path.dirname(liveCheckout);
        repo.createWorktree("factory/live", liveCheckout);
        fs.writeFileSync(path.join(repo.dir, "mod.txt"), "v0\n");
        fs.writeFileSync(path.join(repo.dir, "del.txt"), "gone soon\n");
        repo.git(["add", "mod.txt", "del.txt"]);
        repo.git(["commit", "-m", "seed files"]);
        const multiCheckout = goalCheckout(repo, "multi");
        const multiTask = path.join(root, "multi-tasks", "alpha");
        const partialCheckout = goalCheckout(repo, "partial");
        repo.createWorktree("factory/multi", multiCheckout);
        repo.createWorktree("factory-task/multi/alpha", multiTask);
        repo.createWorktree("factory/partial", partialCheckout);

        commitIn(repo, multiCheckout, "mod.txt", "v1\n", "modify");
        repo.git(["rm", "del.txt"], { cwd: multiCheckout });
        repo.git(["commit", "-m", "delete"], { cwd: multiCheckout });
        commitIn(repo, partialCheckout, "mod.txt", "v1\n", "modify");
        commitIn(repo, partialCheckout, "extra.txt", "extra\n", "unlanded");

        // Unrelated main commit after the fork, then a squash landing, then main moves on.
        fs.writeFileSync(path.join(repo.dir, "unrelated.txt"), "u\n");
        repo.git(["add", "unrelated.txt"]);
        repo.git(["commit", "-m", "unrelated"]);
        repo.git(["merge", "--squash", "factory/multi"]);
        repo.git(["commit", "-m", "squash multi"]);
        fs.writeFileSync(path.join(repo.dir, "mod.txt"), "v2\n");
        repo.git(["add", "mod.txt"]);
        repo.git(["commit", "-m", "main edits mod later"]);

        expect(
          await isGoalBranchLanded(repo.dir, "factory/multi", "main"),
        ).toBe(true);
        expect(
          await isGoalBranchLanded(repo.dir, "factory/partial", "main"),
        ).toBe(false);

        const { out } = await capturedStartup(repo, "live");
        for (const wt of [multiCheckout, multiTask].map(canonicalPath)) {
          expect(fs.existsSync(wt)).toBe(false);
          expect(out).toContain(`removed worktree: ${wt}`);
        }
        expect(fs.existsSync(canonicalPath(partialCheckout))).toBe(true);
      } finally {
        cleanupFlowRepo(repo);
      }
    },
    90_000,
  );

  it.skipIf(process.platform === "win32")(
    "a dirty landed goal checkout is kept",
    async () => {
      const { repo } = setupFlowRepo({ goal: "live" });
      try {
        addGoal(repo, "landed");
        const landedCheckout = goalCheckout(repo, "landed");
        repo.createWorktree("factory/landed", landedCheckout);
        commitIn(repo, landedCheckout, "landed.txt", "landed\n", "landed work");
        repo.git(["merge", "--no-ff", "factory/landed", "-m", "land landed"]);
        fs.writeFileSync(path.join(landedCheckout, "wip.txt"), "wip\n");

        const { out } = await capturedStartup(repo, "live");
        expect(fs.existsSync(canonicalPath(landedCheckout))).toBe(true);
        expect(out).not.toContain(
          `removed worktree: ${canonicalPath(landedCheckout)}`,
        );
        expect(out).toContain(
          `kept worktree: ${canonicalPath(landedCheckout)} (uncommitted work)`,
        );
      } finally {
        cleanupFlowRepo(repo);
      }
    },
    90_000,
  );

  it.skipIf(process.platform === "win32")(
    "a deleted-branch goal with registered entries is removed; a queued goal without entries keeps its dirs",
    async () => {
      const { repo } = setupFlowRepo({ goal: "live" });
      try {
        addGoal(repo, "gone");
        addGoal(repo, "queued");
        const liveCheckout = goalCheckout(repo, "live");
        const root = path.dirname(liveCheckout);
        repo.createWorktree("factory/live", liveCheckout);
        const goneCheckout = goalCheckout(repo, "gone");
        const goneTask = path.join(root, "gone-tasks", "alpha");
        repo.createWorktree("factory/gone", goneCheckout);
        repo.createWorktree("factory-task/gone/alpha", goneTask);
        repo.git(["checkout", "--detach"], { cwd: goneCheckout });
        repo.git(["branch", "-D", "factory/gone"]);
        const queuedDir = path.join(root, "queued");
        const queuedTasks = path.join(root, "queued-tasks", "alpha");
        fs.mkdirSync(queuedDir, { recursive: true });
        fs.mkdirSync(queuedTasks, { recursive: true });

        const { out } = await capturedStartup(repo, "live");
        for (const wt of [goneCheckout, goneTask].map(canonicalPath)) {
          expect(fs.existsSync(wt)).toBe(false);
          expect(out).toContain(`removed worktree: ${wt}`);
        }
        for (const dir of [queuedDir, queuedTasks, liveCheckout].map(
          canonicalPath,
        ))
          expect(fs.existsSync(dir)).toBe(true);
      } finally {
        cleanupFlowRepo(repo);
      }
    },
    90_000,
  );

  startupNeverDeletesRoots();
});
