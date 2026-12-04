import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { commitAll } from "../../src/core/git/commit.js";
import { attemptStewardMerge } from "../../src/kernel/steward/merge.js";
import type { TmpRepo } from "../helpers/tmp-repo.js";
import {
  commitOnBranch,
  makeRepoSetRuntime,
  makeWorkspace,
  prepareApprovedTask,
  taskStateOf,
} from "./multirepo-landing-helpers.js";
import { cleanupFlowRepo } from "./s2-helpers.js";

const exists = (worktree: string, file: string): boolean =>
  fs.existsSync(path.join(worktree, file));

describe("steward base-follow merge across repos", () => {
  it("merges the goal advance into every repo's task worktree", async () => {
    const { projects, goal } = makeWorkspace(2, [
      { id: "green", command: "true" },
    ]);
    const [, sibling] = projects as [TmpRepo, TmpRepo];
    try {
      const runtime = await makeRepoSetRuntime(projects, goal);
      const { file, ensured } = await prepareApprovedTask(
        runtime,
        projects,
        "alpha",
        true,
      );
      fs.writeFileSync(path.join(runtime.paths.goalCheckout, "p.txt"), "p\n");
      await commitAll(runtime.repo, runtime.paths.goalCheckout, "advance p");
      commitOnBranch(
        sibling,
        `factory/${goal}`,
        "s1.txt",
        "s1\n",
        "advance s1",
      );

      const attempt = await attemptStewardMerge(
        runtime,
        file,
        await runtime.store.listRecords(),
        1,
        await taskStateOf(runtime, "alpha"),
        undefined,
        { slug: "alpha", kind: "conflict" },
      );

      expect(attempt).toMatchObject({ ok: true, agentTurn: false });
      expect(exists(ensured.repos[0]!.path, "p.txt")).toBe(true);
      expect(exists(ensured.repos[1]!.path, "s1.txt")).toBe(true);
    } finally {
      for (const repo of projects) cleanupFlowRepo(repo);
    }
  }, 90_000);

  it("names a conflicting sibling repo and leaves its tree clean", async () => {
    const { projects, goal } = makeWorkspace(2, [
      { id: "green", command: "true" },
    ]);
    const [, sibling] = projects as [TmpRepo, TmpRepo];
    try {
      const runtime = await makeRepoSetRuntime(projects, goal);
      const { file, ensured } = await prepareApprovedTask(
        runtime,
        projects,
        "beta",
        true,
      );
      const siblingWt = ensured.repos[1]!.path;
      fs.writeFileSync(path.join(siblingWt, "clash.txt"), "task\n");
      await commitAll(runtime.repos[1]!, siblingWt, "task clash");
      commitOnBranch(
        sibling,
        `factory/${goal}`,
        "clash.txt",
        "goal\n",
        "goal clash",
      );

      const attempt = await attemptStewardMerge(
        runtime,
        file,
        await runtime.store.listRecords(),
        1,
        await taskStateOf(runtime, "beta"),
        undefined,
        { slug: "beta", kind: "conflict" },
      );

      const name = path.basename(sibling.dir);
      expect(attempt).toEqual({
        ok: false,
        cause: { kind: "base-conflict", detail: `${name}/clash.txt` },
        agentTurn: false,
      });
      expect(
        sibling.git(["status", "--porcelain"], { cwd: siblingWt }).stdout,
      ).toBe("");
    } finally {
      for (const repo of projects) cleanupFlowRepo(repo);
    }
  }, 90_000);

  it("fails loudly on a dirty sibling repo and leaves its uncommitted change intact", async () => {
    const { projects, goal } = makeWorkspace(2, [
      { id: "green", command: "true" },
    ]);
    const [, sibling] = projects as [TmpRepo, TmpRepo];
    try {
      const runtime = await makeRepoSetRuntime(projects, goal);
      const { file, ensured } = await prepareApprovedTask(
        runtime,
        projects,
        "gamma",
        true,
      );
      const siblingWt = ensured.repos[1]!.path;
      commitOnBranch(
        sibling,
        `factory/${goal}`,
        "s1.txt",
        "s1\n",
        "advance s1",
      );
      fs.writeFileSync(path.join(siblingWt, "gamma-1.txt"), "uncommitted\n");

      const attempt = await attemptStewardMerge(
        runtime,
        file,
        await runtime.store.listRecords(),
        1,
        await taskStateOf(runtime, "gamma"),
        undefined,
        { slug: "gamma", kind: "conflict" },
      );

      const name = path.basename(sibling.dir);
      expect(attempt).toEqual({
        ok: false,
        cause: { kind: "merge-failed", detail: `${name}: dirty worktree` },
        agentTurn: false,
      });
      expect(fs.readFileSync(path.join(siblingWt, "gamma-1.txt"), "utf8")).toBe(
        "uncommitted\n",
      );
      expect(
        sibling.git(["status", "--porcelain"], { cwd: siblingWt }).stdout,
      ).toContain("gamma-1.txt");
      expect(exists(siblingWt, "s1.txt")).toBe(false);
    } finally {
      for (const repo of projects) cleanupFlowRepo(repo);
    }
  }, 90_000);

  it("leaves primary dirty handling unchanged with merge-failed", async () => {
    const { projects, goal } = makeWorkspace(2, [
      { id: "green", command: "true" },
    ]);
    const [primary] = projects as [TmpRepo, TmpRepo];
    try {
      const runtime = await makeRepoSetRuntime(projects, goal);
      const { file, ensured } = await prepareApprovedTask(
        runtime,
        projects,
        "delta",
        true,
      );
      const primaryWt = ensured.repos[0]!.path;
      fs.writeFileSync(
        path.join(runtime.paths.goalCheckout, "p1.txt"),
        "goal\n",
      );
      await commitAll(runtime.repo, runtime.paths.goalCheckout, "advance p1");
      fs.writeFileSync(path.join(primaryWt, "p1.txt"), "uncommitted\n");

      const attempt = await attemptStewardMerge(
        runtime,
        file,
        await runtime.store.listRecords(),
        1,
        await taskStateOf(runtime, "delta"),
        undefined,
        { slug: "delta", kind: "conflict" },
      );

      expect(attempt.ok).toBe(false);
      expect(attempt.agentTurn).toBe(false);
      expect(attempt.cause?.kind).toBe("merge-failed");
      expect(fs.readFileSync(path.join(primaryWt, "p1.txt"), "utf8")).toBe(
        "uncommitted\n",
      );
      expect(
        primary.git(["status", "--porcelain"], { cwd: primaryWt }).stdout,
      ).toContain("p1.txt");
    } finally {
      for (const repo of projects) cleanupFlowRepo(repo);
    }
  }, 90_000);
});
