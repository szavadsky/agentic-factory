import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { canonicalPath } from "../../src/core/fs.js";
import {
  baselineScratchPath,
  resetBaselineWorktree,
} from "../../src/kernel/baseline-reuse.js";
import { recoverLaunch } from "../../src/kernel/recovery.js";
import {
  ensureTaskWorktree,
  prepareIntegrationCheckout,
} from "../../src/kernel/worktree.js";
import { removeWorktree } from "../../src/kernel/worktree/sweep.js";
import type { TmpRepo } from "../helpers/tmp-repo.js";
import { task } from "./helpers.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  setupFlowRepo,
  writeTask,
} from "./s2-helpers.js";

/** Canonical paths git still registers in `repo`. */
function registeredPaths(repo: TmpRepo): string[] {
  return repo
    .git(["worktree", "list", "--porcelain"])
    .stdout.split("\n")
    .filter((line) => line.startsWith("worktree "))
    .map((line) => canonicalPath(line.slice("worktree ".length)));
}

describe("stale worktree registrations", () => {
  it("ensure prunes a stale registration at the target and recreates the tree", async () => {
    const { repo, goal } = setupFlowRepo();
    try {
      const runtime = await makeRuntime(repo, goal, {});
      const file = task("alpha");
      await writeTask(runtime, file);
      const first = await ensureTaskWorktree(runtime, file);
      expect(first.error).toBeUndefined();
      expect(first.created).toBe(true);

      // The tree is gone but its registration remains: the state an fs.rm
      // fallback without a prune, or an external delete, leaves behind.
      fs.rmSync(first.path, { recursive: true, force: true });
      expect(fs.existsSync(first.path)).toBe(false);
      expect(registeredPaths(repo)).toContain(canonicalPath(first.path));

      const second = await ensureTaskWorktree(runtime, file);
      expect(second.error).toBeUndefined();
      expect(second.created).toBe(true);
      expect(second.path).toBe(first.path);
      expect(fs.existsSync(path.join(second.path, ".git"))).toBe(true);
      expect(repo.git(["rev-parse", "HEAD"], { cwd: second.path }).code).toBe(
        0,
      );
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);

  it("recreates a wrong-branch goal checkout whose registration survives a failed remove", async () => {
    const { repo, goal } = setupFlowRepo();
    try {
      const runtime = await makeRuntime(repo, goal, {});
      const checkout = runtime.paths.goalCheckout;
      repo.git(["checkout", "-B", "operator-fix"], { cwd: checkout });
      // A locked worktree makes `worktree remove --force` fail while its
      // registration stays live; the add must clear both.
      repo.git(["worktree", "lock", checkout]);
      expect(
        repo.git(["worktree", "remove", "--force", checkout], {
          allowFail: true,
        }).code,
      ).not.toBe(0);

      await prepareIntegrationCheckout(runtime);

      expect(
        repo
          .git(["rev-parse", "--abbrev-ref", "HEAD"], { cwd: checkout })
          .stdout.trim(),
      ).toBe(runtime.paths.integrationBranch);
      expect(registeredPaths(repo)).toContain(canonicalPath(checkout));
      expect(fs.existsSync(path.join(checkout, ".git"))).toBe(true);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);

  it("an add keeps a registration whose directory still exists", async () => {
    const { repo, goal } = setupFlowRepo();
    try {
      const runtime = await makeRuntime(repo, goal, {});
      const alpha = task("alpha");
      const beta = task("beta");
      await writeTask(runtime, alpha);
      await writeTask(runtime, beta);
      const live = await ensureTaskWorktree(runtime, alpha);
      expect(live.error).toBeUndefined();
      fs.writeFileSync(path.join(live.path, "work.txt"), "kept\n");

      // Adding another tree prunes stale entries; this one has a directory
      // with work, so it must survive untouched.
      const other = await ensureTaskWorktree(runtime, beta);
      expect(other.error).toBeUndefined();
      expect(registeredPaths(repo)).toContain(canonicalPath(live.path));
      expect(fs.readFileSync(path.join(live.path, "work.txt"), "utf8")).toBe(
        "kept\n",
      );
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);

  it("recovery prunes stale registrations unconditionally", async () => {
    const { repo, goal } = setupFlowRepo();
    try {
      const runtime = await makeRuntime(repo, goal, {});
      const file = task("alpha");
      await writeTask(runtime, file);
      const ensured = await ensureTaskWorktree(runtime, file);
      expect(ensured.error).toBeUndefined();

      // A live task's tree keeps its registration through the sweep, so only
      // an unconditional recovery prune can clear the stale entry.
      fs.rmSync(ensured.path, { recursive: true, force: true });
      expect(registeredPaths(repo)).toContain(canonicalPath(ensured.path));

      await recoverLaunch(runtime);
      expect(registeredPaths(repo)).not.toContain(canonicalPath(ensured.path));
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);

  it("removeWorktree prunes the registration its fs.rm fallback orphaned", async () => {
    const { repo, goal } = setupFlowRepo();
    try {
      const runtime = await makeRuntime(repo, goal, {});
      const file = task("alpha");
      await writeTask(runtime, file);
      const ensured = await ensureTaskWorktree(runtime, file);
      expect(ensured.error).toBeUndefined();

      // With the gitdir link gone, `git worktree remove` refuses and the
      // fs.rm fallback is the removal that actually happens.
      fs.rmSync(path.join(ensured.path, ".git"));
      expect(
        repo.git(["worktree", "remove", "--force", ensured.path], {
          allowFail: true,
        }).code,
      ).not.toBe(0);

      await removeWorktree(runtime.repo, repo.dir, ensured.path);
      expect(fs.existsSync(ensured.path)).toBe(false);
      expect(registeredPaths(repo)).not.toContain(canonicalPath(ensured.path));
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);

  it("resetBaselineWorktree prunes after its fs.rm fallback before re-adding", async () => {
    const { repo, goal } = setupFlowRepo();
    try {
      const runtime = await makeRuntime(repo, goal, {});
      const head = repo.git(["rev-parse", "HEAD"]).stdout.trim();
      const dir = baselineScratchPath(
        runtime.configs,
        repo.dir,
        runtime.paths.goalDir,
        runtime.paths.goalCheckout,
      );
      expect(await resetBaselineWorktree(repo.dir, dir, head)).toEqual({
        ok: true,
      });

      // A broken gitdir link makes the reset and the git removal fail; the
      // fs.rm fallback removes the directory and must prune its registration
      // before the re-add.
      fs.rmSync(path.join(dir, ".git"));
      expect(await resetBaselineWorktree(repo.dir, dir, head)).toEqual({
        ok: true,
      });
      expect(fs.existsSync(path.join(dir, ".git"))).toBe(true);
      expect(repo.git(["rev-parse", "HEAD"], { cwd: dir }).stdout.trim()).toBe(
        head,
      );
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);

  it("resetBaselineWorktree prunes a stale registration when the directory is missing", async () => {
    const { repo, goal } = setupFlowRepo();
    try {
      const runtime = await makeRuntime(repo, goal, {});
      const head = repo.git(["rev-parse", "HEAD"]).stdout.trim();
      const dir = baselineScratchPath(
        runtime.configs,
        repo.dir,
        runtime.paths.goalDir,
        runtime.paths.goalCheckout,
      );
      expect(await resetBaselineWorktree(repo.dir, dir, head)).toEqual({
        ok: true,
      });

      // The directory is gone but its registration remains: the reset must
      // prune before re-adding, or git refuses the add as already registered.
      fs.rmSync(dir, { recursive: true, force: true });
      expect(registeredPaths(repo)).toContain(canonicalPath(dir));
      expect(await resetBaselineWorktree(repo.dir, dir, head)).toEqual({
        ok: true,
      });
      expect(repo.git(["rev-parse", "HEAD"], { cwd: dir }).stdout.trim()).toBe(
        head,
      );
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);
});
