import { describe, expect, it } from "bun:test";
import path from "node:path";
import { readYaml } from "../../src/core/records/io.js";
import { squashTaskBranches } from "../../src/kernel/integrate/landing.js";
import { refMove } from "../../src/kernel/integrate/merge.js";
import { mergeTask } from "../../src/kernel/integrate/merge-checks.js";
import { scriptMeta } from "../../src/kernel/record.js";
import type { RefMovePlan } from "../../src/kernel/types.js";
import { taskBranchName } from "../../src/kernel/worktree.js";
import type { TmpRepo } from "../helpers/tmp-repo.js";
import {
  branchTips,
  headOf,
  makeRepoSetRuntime,
  makeWorkspace,
  prepareApprovedTask,
  runChecksFor,
  taskStateOf,
} from "./multirepo-landing-helpers.js";
import { cleanupFlowRepo } from "./s2-helpers.js";

describe("multi-repo landing recovery", () => {
  it("rolls a crashed mid-landing journal back to every old ref before the next merge", async () => {
    const { projects, goal } = makeWorkspace(2, [
      { id: "green", command: "true" },
    ]);
    const [app, sibling] = projects as [TmpRepo, TmpRepo];
    try {
      const runtime = await makeRepoSetRuntime(projects, goal);
      const branch = runtime.paths.integrationBranch;
      const { file, ensured } = await prepareApprovedTask(
        runtime,
        projects,
        "crash",
        true,
      );
      await runChecksFor(runtime, file, ensured.path);
      const plan = await squashTaskBranches(runtime, file, 1, 1);
      expect(plan).toBeDefined();
      expect(plan?.refMoves).toHaveLength(2);
      const oldHeads = projects.map((repo) => headOf(repo, branch));
      const tips = branchTips(projects, taskBranchName(runtime, "crash"));

      const turn = await runtime.store.startRecord({
        ...scriptMeta(1, "merge", { slug: "crash", round: 1 }),
        commit: plan!.commit,
        refMoves: plan!.refMoves,
      });
      // Crash after the first ref moved and before the second.
      await refMove(runtime, plan!.refMoves[0]!.to, plan!.refMoves[0]!.from);
      expect(headOf(app, branch)).toBe(plan!.refMoves[0]!.to);
      await runtime.store.records.close(path.basename(turn.dir), {
        stop: { kind: "infra", cause: "crash" },
        ok: false,
      });

      const records = await runtime.store.listRecords();
      const journal = records.find(
        (record) => record.slug === "crash" && record.refMoves?.length === 2,
      )!;
      expect(journal.refMoves?.map((move) => move.from)).toEqual(oldHeads);
      // The first mergeTask call must only replay the journal.
      await mergeTask(runtime, file, 1, await taskStateOf(runtime, "crash"));
      expect(projects.map((repo) => headOf(repo, branch))).toEqual(oldHeads);
      expect(branchTips(projects, taskBranchName(runtime, "crash"))).toEqual(
        tips,
      );
      const resolved = (await runtime.store.listRecords()).find(
        (record) => record.seq === journal.seq,
      )!;
      expect(resolved.refMoves).toEqual([]);
      expect(resolved.stop?.kind).toBe("infra");

      // The clean retry starts from the old heads and advances both repos.
      await mergeTask(runtime, file, 1, await taskStateOf(runtime, "crash"));
      for (const [index, repo] of projects.entries()) {
        expect(headOf(repo, branch)).not.toBe(oldHeads[index]);
      }
      expect(branchTips(projects, taskBranchName(runtime, "crash"))).toEqual(
        tips,
      );
    } finally {
      for (const repo of projects) cleanupFlowRepo(repo);
    }
  }, 90_000);

  it("keeps every ref when recovery finds the whole journal already landed", async () => {
    const { projects, goal } = makeWorkspace(2, [
      { id: "green", command: "true" },
    ]);
    const [app] = projects as [TmpRepo, TmpRepo];
    try {
      const runtime = await makeRepoSetRuntime(projects, goal);
      const branch = runtime.paths.integrationBranch;
      const { file, ensured } = await prepareApprovedTask(
        runtime,
        projects,
        "landed",
        true,
      );
      await runChecksFor(runtime, file, ensured.path);
      const plan = await squashTaskBranches(runtime, file, 1, 1);
      expect(plan).toBeDefined();
      const moves = plan!.refMoves;
      expect(moves).toHaveLength(2);
      const tips = branchTips(projects, taskBranchName(runtime, "landed"));

      const turn = await runtime.store.startRecord({
        ...scriptMeta(1, "merge", { slug: "landed", round: 1 }),
        commit: plan!.commit,
        refMoves: moves,
      });
      // Crash after every ref move landed and before the record was closed.
      for (const move of moves) {
        const squash = plan!.squashes.find(
          (candidate) => candidate.paths.repoRoot === move.repoRoot,
        )!;
        await refMove(runtime, move.to, move.from, squash.paths);
      }
      await runtime.store.records.close(path.basename(turn.dir), {
        stop: { kind: "infra", cause: "crash" },
        ok: false,
      });
      const landedHeads = moves.map((move) => move.to);
      expect(projects.map((repo) => headOf(repo, branch))).toEqual(landedHeads);

      await mergeTask(runtime, file, 1, await taskStateOf(runtime, "landed"));

      expect(projects.map((repo) => headOf(repo, branch))).toEqual(landedHeads);
      expect(branchTips(projects, taskBranchName(runtime, "landed"))).toEqual(
        tips,
      );
      const merge = (await runtime.store.listRecords()).find(
        (record) =>
          record.slug === "landed" &&
          record.step === "merge" &&
          record.ok === true,
      )!;
      expect(merge.refMoves).toEqual(moves);
      expect(
        app
          .git(["rev-parse", "HEAD"], { cwd: runtime.paths.goalCheckout })
          .stdout.trim(),
      ).toBe(moves[0]!.to);
    } finally {
      for (const repo of projects) cleanupFlowRepo(repo);
    }
  }, 90_000);

  it("aborts the landing and rolls back earlier moves when a repo's ref moved concurrently", async () => {
    const { projects, goal } = makeWorkspace(2, [
      { id: "green", command: "true" },
    ]);
    const [app, sibling] = projects as [TmpRepo, TmpRepo];
    try {
      const runtime = await makeRepoSetRuntime(projects, goal);
      const branch = runtime.paths.integrationBranch;
      const { file, ensured } = await prepareApprovedTask(
        runtime,
        projects,
        "race",
        true,
      );
      await runChecksFor(runtime, file, ensured.path);
      const oldHeads = projects.map((repo) => headOf(repo, branch));
      const tips = branchTips(projects, taskBranchName(runtime, "race"));

      const primary = runtime.repos[0]!;
      const runPrimary = primary.writeLock.runExclusive.bind(primary.writeLock);
      let journalSeen = false;
      const observeJournal = async () => {
        if (journalSeen) return;
        const open = (await runtime.store.listRecords()).find(
          (record) =>
            record.slug === "race" &&
            record.step === "merge" &&
            !record.endedAt,
        );
        if (!open) return;
        journalSeen = true;
        const started = await readYaml<{ refMoves?: RefMovePlan[] }>(
          runtime.store.records.file(open, "started.yaml"),
        );
        expect(started.refMoves?.map((move) => move.from)).toEqual(oldHeads);
      };
      primary.writeLock.runExclusive = async (fn) => {
        await observeJournal();
        return runPrimary(fn);
      };

      sibling.writeFile("outside.txt", "outside\n");
      const outside = sibling.commit("outside landing");
      const repo = runtime.repos[1]!;
      const runExclusive = repo.writeLock.runExclusive.bind(repo.writeLock);
      let armed = true;
      repo.writeLock.runExclusive = async (fn) => {
        if (armed) {
          await observeJournal();
          armed = false;
          sibling.git([
            "update-ref",
            `refs/heads/${branch}`,
            outside,
            oldHeads[1]!,
          ]);
        }
        return runExclusive(fn);
      };

      await mergeTask(runtime, file, 1, await taskStateOf(runtime, "race"));

      expect(journalSeen).toBe(true);
      expect(headOf(app, branch)).toBe(oldHeads[0]!);
      // The outside commit is never overwritten.
      expect(headOf(sibling, branch)).toBe(outside);
      expect(branchTips(projects, taskBranchName(runtime, "race"))).toEqual(
        tips,
      );
      const failed = (await runtime.store.listRecords()).find(
        (record) =>
          record.slug === "race" &&
          record.step === "merge" &&
          record.ok === false,
      )!;
      const started = await readYaml<{ refMoves?: RefMovePlan[] }>(
        runtime.store.records.file(failed, "started.yaml"),
      );
      expect(started.refMoves?.map((move) => move.from)).toEqual(oldHeads);
      expect(failed.cause?.kind).toBe("integration-moved");
      expect(failed.refMoves).toEqual([]);
      expect(
        (await runtime.store.listRecords()).some(
          (record) =>
            record.slug === "race" &&
            record.step === "merge" &&
            record.ok === true,
        ),
      ).toBe(false);
    } finally {
      for (const repo of projects) cleanupFlowRepo(repo);
    }
  }, 90_000);
});
