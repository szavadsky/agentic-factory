import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { canonicalPath } from "../../src/core/fs.js";
import { parseWorktreeEntries } from "../../src/core/git/status.js";
import { openTaskWorktree } from "../../src/kernel/flow-worktree.js";
import { PreflightError, preflight } from "../../src/kernel/preflight.js";
import { scriptMeta } from "../../src/kernel/record.js";
import type { KernelRuntime } from "../../src/kernel/types.js";
import { ensureTaskWorktree } from "../../src/kernel/worktree.js";
import { healDetachedTaskWorktree } from "../../src/kernel/worktree/heal.js";
import { deriveState, task } from "./helpers.js";
import { withFlow } from "./flow-harness.js";
import { goalCheckout, writeTask } from "./s2-helpers.js";
import type { TmpRepo } from "../helpers/tmp-repo.js";

function headOf(repo: TmpRepo, wt: string): string {
  return repo.git(["rev-parse", "HEAD"], { cwd: wt }).stdout.trim();
}

function branchOf(repo: TmpRepo, wt: string): string {
  return repo
    .git(["rev-parse", "--abbrev-ref", "HEAD"], { cwd: wt })
    .stdout.trim();
}

function commitIn(
  repo: TmpRepo,
  wt: string,
  file: string,
  text: string,
): string {
  fs.writeFileSync(path.join(wt, file), text, "utf8");
  repo.git(["add", file], { cwd: wt });
  repo.git(["commit", "-m", `add ${file}`], { cwd: wt });
  return headOf(repo, wt);
}

function registeredEntry(
  repo: TmpRepo,
  wt: string,
): { branch?: string } | undefined {
  const listing = repo.git(["worktree", "list", "--porcelain"]).stdout;
  return parseWorktreeEntries(listing).find(
    (entry) => canonicalPath(entry.path) === canonicalPath(wt),
  );
}

async function runPreflight(runtime: KernelRuntime) {
  return preflight({
    configs: runtime.configs,
    paths: runtime.paths,
    repoPaths: runtime.repoPaths,
    ...(runtime.target ? { target: runtime.target } : {}),
    store: runtime.store,
    harnesses: runtime.harnesses,
    baseGates: false,
  });
}

async function detachAtTipWithWork(repo: TmpRepo, wt: string): Promise<string> {
  const commit = commitIn(repo, wt, "alpha.txt", "alpha\n");
  fs.writeFileSync(path.join(wt, "alpha.txt"), "alpha staged\n", "utf8");
  repo.git(["add", "alpha.txt"], { cwd: wt });
  fs.writeFileSync(path.join(wt, "dirty.txt"), "keep me\n", "utf8");
  repo.git(["checkout", "--detach", "HEAD"], { cwd: wt });
  return commit;
}

describe("task worktree HEAD heal", () => {
  it("heals a worktree detached at its branch tip at setup, preserving uncommitted work", async () => {
    await withFlow({}, async ({ repo, runtime }) => {
      const file = task("alpha");
      await writeTask(runtime, file);
      const ensured = await ensureTaskWorktree(runtime, file);
      expect(ensured.error).toBeUndefined();
      const commit = await detachAtTipWithWork(repo, ensured.path);
      expect(branchOf(repo, ensured.path)).toBe("HEAD");

      const healed = await ensureTaskWorktree(runtime, file);

      expect(healed.error).toBeUndefined();
      expect(healed.healed).toMatchObject({
        slug: "alpha",
        branch: ensured.branch,
        commit,
        priorState: `detached at ${commit}`,
      });
      expect(branchOf(repo, ensured.path)).toBe(ensured.branch);
      expect(headOf(repo, ensured.path)).toBe(commit);
      expect(registeredEntry(repo, ensured.path)?.branch).toBe(
        `refs/heads/${ensured.branch}`,
      );
      expect(
        fs.readFileSync(path.join(ensured.path, "alpha.txt"), "utf8"),
      ).toBe("alpha staged\n");
      expect(
        fs.readFileSync(path.join(ensured.path, "dirty.txt"), "utf8"),
      ).toBe("keep me\n");

      const again = await ensureTaskWorktree(runtime, file);
      expect(again.error).toBeUndefined();
      expect(again.healed).toBeUndefined();
      expect(branchOf(repo, ensured.path)).toBe(ensured.branch);
      expect(headOf(repo, ensured.path)).toBe(commit);
      expect(
        fs.readFileSync(path.join(ensured.path, "alpha.txt"), "utf8"),
      ).toBe("alpha staged\n");
      expect(
        fs.readFileSync(path.join(ensured.path, "dirty.txt"), "utf8"),
      ).toBe("keep me\n");
    });
  }, 60_000);

  it("leaves a worktree detached away from its branch tip untouched and parks containment", async () => {
    await withFlow({}, async ({ repo, runtime }) => {
      const file = task("alpha");
      await writeTask(runtime, file);
      const ensured = await ensureTaskWorktree(runtime, file);
      const first = commitIn(repo, ensured.path, "one.txt", "one\n");
      const tip = commitIn(repo, ensured.path, "two.txt", "two\n");
      repo.git(["checkout", "--detach", first], { cwd: ensured.path });
      fs.writeFileSync(
        path.join(ensured.path, "dirty.txt"),
        "keep me\n",
        "utf8",
      );

      const refused = await ensureTaskWorktree(runtime, file);

      expect(refused.error).toContain("alpha");
      expect(refused.error).toContain(`detached at ${first}`);
      expect(refused.error).toContain(tip);
      expect(refused.errorCauseKind).toBe("containment");
      expect(branchOf(repo, ensured.path)).toBe("HEAD");
      expect(headOf(repo, ensured.path)).toBe(first);
      expect(
        fs.readFileSync(path.join(ensured.path, "dirty.txt"), "utf8"),
      ).toBe("keep me\n");

      const state = (await deriveState(runtime)).tasks["alpha"]!;
      const opened = await openTaskWorktree(runtime, file, state, 1);
      expect("result" in opened).toBe(true);
      const parks = (await runtime.store.listRecords()).filter(
        (record) => record.step === "park",
      );
      expect(parks).toHaveLength(1);
      expect(parks[0]!.cause?.kind).toBe("containment");
      expect(parks[0]!.cause?.detail).toContain("alpha");
    });
  }, 60_000);

  it("leaves a worktree on another branch untouched at setup and preflight for the decide turn", async () => {
    await withFlow({}, async ({ repo, runtime }) => {
      const file = task("alpha");
      await writeTask(runtime, file);
      const ensured = await ensureTaskWorktree(runtime, file);
      const commit = commitIn(repo, ensured.path, "alpha.txt", "alpha\n");
      repo.git(["branch", "side-branch"], { cwd: ensured.path });
      repo.git(["checkout", "side-branch"], { cwd: ensured.path });

      const result = await ensureTaskWorktree(runtime, file);

      // An attached foreign branch is the branch-switch containment state
      // settle owns (approve merges it, reject sends the turn back), so the
      // ensure seam leaves it untouched instead of pre-parking.
      expect(result.error).toBeUndefined();
      expect(result.healed).toBeUndefined();
      expect(branchOf(repo, ensured.path)).toBe("side-branch");
      expect(headOf(repo, ensured.path)).toBe(commit);

      const preflight = await runPreflight(runtime);
      expect(preflight.healed).toBeUndefined();
      expect(branchOf(repo, ensured.path)).toBe("side-branch");
      expect(headOf(repo, ensured.path)).toBe(commit);
    });
  }, 60_000);

  it("heals a detached-at-tip worktree at preflight and records the heal", async () => {
    await withFlow({}, async ({ repo, runtime }) => {
      const file = task("alpha");
      await writeTask(runtime, file);
      const ensured = await ensureTaskWorktree(runtime, file);
      const commit = await detachAtTipWithWork(repo, ensured.path);

      const result = await runPreflight(runtime);

      expect(result.healed).toHaveLength(1);
      expect(result.healed![0]).toMatchObject({
        slug: "alpha",
        branch: ensured.branch,
        commit,
        priorState: `detached at ${commit}`,
      });
      expect(branchOf(repo, ensured.path)).toBe(ensured.branch);
      expect(headOf(repo, ensured.path)).toBe(commit);
      expect(
        fs.readFileSync(path.join(ensured.path, "dirty.txt"), "utf8"),
      ).toBe("keep me\n");
    });
  }, 60_000);

  it("warns on an unhealable detached worktree at preflight without refusing the launch and leaves it untouched", async () => {
    await withFlow({}, async ({ repo, runtime }) => {
      const file = task("alpha");
      await writeTask(runtime, file);
      const ensured = await ensureTaskWorktree(runtime, file);
      const first = commitIn(repo, ensured.path, "one.txt", "one\n");
      const tip = commitIn(repo, ensured.path, "two.txt", "two\n");
      repo.git(["checkout", "--detach", first], { cwd: ensured.path });

      // Preflight warns in the launch log instead of refusing the launch;
      // the ensure path parks the task on dispatch.
      const result = await runPreflight(runtime);
      expect(result.healed).toBeUndefined();
      expect(branchOf(repo, ensured.path)).toBe("HEAD");
      expect(headOf(repo, ensured.path)).toBe(first);
    });
  }, 60_000);

  it("does not block preflight on a settled task's detached worktree", async () => {
    await withFlow({}, async ({ repo, runtime }) => {
      const file = task("alpha");
      await writeTask(runtime, file);
      const ensured = await ensureTaskWorktree(runtime, file);
      const first = commitIn(repo, ensured.path, "one.txt", "one\n");
      const tip = commitIn(repo, ensured.path, "two.txt", "two\n");
      repo.git(["checkout", "--detach", first], { cwd: ensured.path });
      await runtime.store.appendRecord(
        scriptMeta(1, "merge", { slug: "alpha" }),
        { ok: true, commit: tip },
      );

      const result = await runPreflight(runtime);

      expect(result.healed).toBeUndefined();
      expect(branchOf(repo, ensured.path)).toBe("HEAD");
      expect(headOf(repo, ensured.path)).toBe(first);
    });
  }, 60_000);

  it("re-evaluates the goal branch at preflight: present passes, genuinely absent is a finding", async () => {
    await withFlow({}, async ({ repo, runtime }) => {
      const file = task("alpha");
      await writeTask(runtime, file);
      await ensureTaskWorktree(runtime, file);

      const before = await runPreflight(runtime);
      expect(before.healed).toBeUndefined();

      repo.git(["worktree", "remove", "--force", goalCheckout(repo, "demo")]);
      repo.git(["branch", "-D", "factory/demo"]);

      let error: unknown;
      try {
        await runPreflight(runtime);
      } catch (err) {
        error = err;
      }

      expect(error).toBeInstanceOf(PreflightError);
      expect(
        (error as PreflightError).findings.some((finding) =>
          finding.message.includes('branch "factory/demo" does not exist'),
        ),
      ).toBe(true);
    });
  }, 60_000);
});

describe("task worktree HEAD heal preservation bounds", () => {
  it("leaves a detached worktree untouched when another worktree holds its branch", async () => {
    await withFlow({}, async ({ repo, runtime }) => {
      const file = task("alpha");
      await writeTask(runtime, file);
      const ensured = await ensureTaskWorktree(runtime, file);
      const commit = await detachAtTipWithWork(repo, ensured.path);
      const occupant = path.join(path.dirname(ensured.path), "occupant-alpha");
      repo.git(["worktree", "add", occupant, ensured.branch], {
        cwd: ensured.path,
      });

      const refused = await ensureTaskWorktree(runtime, file);

      expect(refused.error).toContain("already checked out at");
      expect(refused.errorCauseKind).toBe("containment");
      expect(branchOf(repo, ensured.path)).toBe("HEAD");
      expect(headOf(repo, ensured.path)).toBe(commit);
      expect(
        fs.readFileSync(path.join(ensured.path, "dirty.txt"), "utf8"),
      ).toBe("keep me\n");
      expect(branchOf(repo, occupant)).toBe(ensured.branch);
      expect(headOf(repo, occupant)).toBe(commit);
    });
  }, 60_000);

  it("leaves a detached worktree untouched while a cherry-pick is in flight", async () => {
    await withFlow({}, async ({ repo, runtime }) => {
      const file = task("alpha");
      await writeTask(runtime, file);
      const ensured = await ensureTaskWorktree(runtime, file);
      commitIn(repo, ensured.path, "alpha.txt", "base\n");
      repo.git(["checkout", "-b", "cp-side"], { cwd: ensured.path });
      commitIn(repo, ensured.path, "alpha.txt", "side\n");
      repo.git(["checkout", ensured.branch], { cwd: ensured.path });
      const tip = commitIn(repo, ensured.path, "alpha.txt", "main\n");
      repo.git(["checkout", "--detach", "HEAD"], { cwd: ensured.path });
      const picked = repo.git(["cherry-pick", "cp-side"], {
        cwd: ensured.path,
        allowFail: true,
      });
      expect(picked.code).not.toBe(0);
      fs.writeFileSync(
        path.join(ensured.path, "dirty.txt"),
        "keep me\n",
        "utf8",
      );

      const refused = await ensureTaskWorktree(runtime, file);

      expect(refused.error).toContain("in flight");
      expect(refused.errorCauseKind).toBe("containment");
      expect(branchOf(repo, ensured.path)).toBe("HEAD");
      expect(headOf(repo, ensured.path)).toBe(tip);
      const cherryPickHead = repo.git(
        ["rev-parse", "--verify", "CHERRY_PICK_HEAD"],
        { cwd: ensured.path, allowFail: true },
      );
      expect(cherryPickHead.code).toBe(0);
      expect(
        fs.readFileSync(path.join(ensured.path, "dirty.txt"), "utf8"),
      ).toBe("keep me\n");
      expect(
        fs.readFileSync(path.join(ensured.path, "alpha.txt"), "utf8"),
      ).toContain("<<<<<<<");
    });
  }, 60_000);

  it("leaves a detached worktree untouched when its task branch no longer exists", async () => {
    await withFlow({}, async ({ repo, runtime }) => {
      const file = task("alpha");
      await writeTask(runtime, file);
      const ensured = await ensureTaskWorktree(runtime, file);
      const commit = await detachAtTipWithWork(repo, ensured.path);
      repo.git(["branch", "-D", ensured.branch], { cwd: ensured.path });

      const refused = await ensureTaskWorktree(runtime, file);

      expect(refused.error).toContain("does not exist");
      expect(refused.error).toContain(ensured.branch);
      expect(refused.errorCauseKind).toBe("containment");
      expect(branchOf(repo, ensured.path)).toBe("HEAD");
      expect(headOf(repo, ensured.path)).toBe(commit);
      expect(
        fs.readFileSync(path.join(ensured.path, "alpha.txt"), "utf8"),
      ).toBe("alpha staged\n");
      expect(
        fs.readFileSync(path.join(ensured.path, "dirty.txt"), "utf8"),
      ).toBe("keep me\n");
    });
  }, 60_000);

  it("healing one slug at preflight leaves another slug's worktree untouched", async () => {
    await withFlow({}, async ({ repo, runtime }) => {
      await writeTask(runtime, task("alpha"));
      await writeTask(runtime, task("beta"));
      const ensuredAlpha = await ensureTaskWorktree(runtime, task("alpha"));
      const ensuredBeta = await ensureTaskWorktree(runtime, task("beta"));
      const alphaCommit = await detachAtTipWithWork(repo, ensuredAlpha.path);
      const betaCommit = commitIn(repo, ensuredBeta.path, "beta.txt", "beta\n");
      fs.writeFileSync(
        path.join(ensuredBeta.path, "dirty-beta.txt"),
        "beta dirty\n",
        "utf8",
      );
      const betaBranchBefore = branchOf(repo, ensuredBeta.path);
      const betaHeadBefore = headOf(repo, ensuredBeta.path);

      const result = await runPreflight(runtime);

      expect(result.healed).toHaveLength(1);
      expect(result.healed?.[0]).toMatchObject({
        slug: "alpha",
        branch: ensuredAlpha.branch,
        commit: alphaCommit,
        priorState: `detached at ${alphaCommit}`,
      });
      expect(branchOf(repo, ensuredAlpha.path)).toBe(ensuredAlpha.branch);
      expect(headOf(repo, ensuredAlpha.path)).toBe(alphaCommit);
      expect(branchOf(repo, ensuredBeta.path)).toBe(betaBranchBefore);
      expect(headOf(repo, ensuredBeta.path)).toBe(betaHeadBefore);
      expect(headOf(repo, ensuredBeta.path)).toBe(betaCommit);
      expect(
        fs.readFileSync(path.join(ensuredBeta.path, "dirty-beta.txt"), "utf8"),
      ).toBe("beta dirty\n");
    });
  }, 60_000);

  it("never heals the operator checkout itself", async () => {
    await withFlow({}, async ({ repo, runtime }) => {
      const file = task("alpha");
      await writeTask(runtime, file);
      const ensured = await ensureTaskWorktree(runtime, file);
      const branchBefore = branchOf(repo, repo.dir);
      const headBefore = headOf(repo, repo.dir);

      const result = await healDetachedTaskWorktree({
        repoRoot: repo.dir,
        wtPath: repo.dir,
        branch: ensured.branch,
        slug: "alpha",
      });

      expect(result.kind).toBe("unhealable");
      if (result.kind === "unhealable") {
        expect(result.reason).toContain("operator checkout");
      }
      expect(branchOf(repo, repo.dir)).toBe(branchBefore);
      expect(headOf(repo, repo.dir)).toBe(headBefore);
    });
  }, 60_000);
});
