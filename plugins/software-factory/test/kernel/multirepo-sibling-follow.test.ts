import { describe, expect, it } from "bun:test";
import { BaseFollowConflictError } from "../../src/kernel/worktree.js";
import { prepareIntegrationCheckout } from "../../src/kernel/worktree.js";
import type { TmpRepo } from "../helpers/tmp-repo.js";
import {
  commitOnBranch,
  headOf,
  makeRepoSetRuntime,
  makeWorkspace,
} from "./multirepo-landing-helpers.js";
import { cleanupFlowRepo } from "./s2-helpers.js";

const GATES = [{ id: "green", command: "true" }];

const advance = (repo: TmpRepo, rel: string, content: string): string => {
  repo.writeFile(rel, content);
  return repo.commit(`advance ${rel}`);
};

const contains = (repo: TmpRepo, ancestor: string, ref: string): boolean =>
  repo.git(["merge-base", "--is-ancestor", ancestor, ref], { allowFail: true })
    .code === 0;

const parents = (repo: TmpRepo, ref: string): string[] =>
  repo
    .git(["rev-list", "--parents", "-n", "1", ref])
    .stdout.trim()
    .split(" ")
    .slice(1);

describe("sibling goal ref follows its base", () => {
  it("fast-forwards to an advanced base and merges a diverged one", async () => {
    const { projects, goal } = makeWorkspace(3, GATES);
    const [, first, second] = projects as [TmpRepo, TmpRepo, TmpRepo];
    try {
      const branch = `factory/${goal}`;
      const runtime = await makeRepoSetRuntime(projects, goal);

      const advanced = advance(first, "base.txt", "base\n");
      await prepareIntegrationCheckout(runtime);
      expect(headOf(first, branch)).toBe(advanced);
      expect(first.readFile("base.txt")).toBe("base\n");
      expect(
        runtime.repoPaths[1]!.goalCheckout &&
          first
            .git(["rev-parse", "HEAD"], {
              cwd: runtime.repoPaths[1]!.goalCheckout,
            })
            .stdout.trim(),
      ).toBe(advanced);

      const goalSide = commitOnBranch(
        second,
        branch,
        "goal.txt",
        "goal\n",
        "g",
      );
      const baseSide = advance(second, "other.txt", "other\n");
      await prepareIntegrationCheckout(runtime);
      expect(parents(second, branch)).toEqual([goalSide, baseSide]);
      expect(contains(second, baseSide, branch)).toBe(true);
    } finally {
      for (const repo of projects) cleanupFlowRepo(repo);
    }
  }, 90_000);

  it("refuses setup naming the conflicted sibling, leaving its ref and the earlier clean follow", async () => {
    const { projects, goal } = makeWorkspace(3, GATES);
    const [, first, second] = projects as [TmpRepo, TmpRepo, TmpRepo];
    try {
      const branch = `factory/${goal}`;
      const runtime = await makeRepoSetRuntime(projects, goal);

      const firstAdvance = advance(first, "base.txt", "base\n");
      commitOnBranch(second, branch, "same.txt", "goal\n", "goal side");
      advance(second, "same.txt", "base\n");
      const secondRef = headOf(second, branch);

      const err = await prepareIntegrationCheckout(runtime).then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(BaseFollowConflictError);
      expect((err as Error).message).toContain(second.dir);
      expect((err as Error).message).toContain("same.txt");
      expect(headOf(second, branch)).toBe(secondRef);
      expect(headOf(first, branch)).toBe(firstAdvance);

      // The refused setup retries on the next launch, still refusing.
      await expect(prepareIntegrationCheckout(runtime)).rejects.toBeInstanceOf(
        BaseFollowConflictError,
      );
      expect(headOf(second, branch)).toBe(secondRef);
    } finally {
      for (const repo of projects) cleanupFlowRepo(repo);
    }
  }, 90_000);

  it("follows the branch a sibling was cut from, not the configured base", async () => {
    const { projects, goal } = makeWorkspace(2, GATES);
    const [, sibling] = projects as [TmpRepo, TmpRepo];
    try {
      sibling.git(["checkout", "-b", "feature"]);
      advance(sibling, "feature.txt", "f1\n");
      const branch = `factory/${goal}`;
      const runtime = await makeRepoSetRuntime(projects, goal);
      expect(headOf(sibling, branch)).toBe(headOf(sibling, "feature"));

      const onFeature = advance(sibling, "feature.txt", "f2\n");
      sibling.git(["checkout", "main"]);
      const onMain = advance(sibling, "main.txt", "m\n");
      await prepareIntegrationCheckout(runtime);
      expect(headOf(sibling, branch)).toBe(onFeature);
      expect(contains(sibling, onMain, branch)).toBe(false);
    } finally {
      for (const repo of projects) cleanupFlowRepo(repo);
    }
  }, 90_000);

  it("recreates a missing checkout on the existing ref, re-recording the sibling's current branch", async () => {
    const { projects, goal } = makeWorkspace(2, GATES);
    const [, sibling] = projects as [TmpRepo, TmpRepo];
    try {
      sibling.git(["checkout", "-b", "feature"]);
      advance(sibling, "feature.txt", "f1\n");
      const branch = `factory/${goal}`;
      const runtime = await makeRepoSetRuntime(projects, goal);
      const checkout = runtime.repoPaths[1]!.goalCheckout;

      sibling.git(["worktree", "remove", "--force", checkout]);
      const onFeature = advance(sibling, "feature.txt", "f2\n");
      await prepareIntegrationCheckout(runtime);
      expect(headOf(sibling, branch)).toBe(onFeature);
      expect(
        sibling.git(["rev-parse", "HEAD"], { cwd: checkout }).stdout.trim(),
      ).toBe(onFeature);
    } finally {
      for (const repo of projects) cleanupFlowRepo(repo);
    }
  }, 90_000);
});
