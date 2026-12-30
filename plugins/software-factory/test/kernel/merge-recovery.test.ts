import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { removeTreeSync } from "../../src/core/fs-retry.js";
import { commitAll } from "../../src/core/git/commit.js";
import { shellQuote } from "../../src/core/shell-quote.js";
import { FakeHarness } from "../../src/harness/fake/index.js";
import { derive } from "../../src/kernel/derive.js";
import { runDispatch } from "../../src/kernel/dispatch.js";
import { mergePlanStale } from "../../src/kernel/integrate/landing-journal.js";
import { mergeTask } from "../../src/kernel/integrate/merge-task.js";
import type { MergePlan } from "../../src/kernel/integrate/types.js";
import { scriptMeta } from "../../src/kernel/record.js";
import { recoverLaunch } from "../../src/kernel/recovery.js";
import type { KernelRuntime } from "../../src/kernel/types.js";
import {
  ensureTaskWorktree,
  integrationHead,
  removeMergeScratch,
  resetMergeScratch,
  taskBranchName,
  treeSha,
} from "../../src/kernel/worktree.js";
import { noBound } from "../helpers/consult-bound.js";
import { cause, causeText, recordStart, task as taskFile } from "./helpers.js";
import {
  cleanupProbe,
  type GateProbe,
  makeGateProbe,
} from "./multirepo-landing-helpers.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  scriptStallLeave,
  setupFlowRepo,
} from "./s2-helpers.js";
import { outcome } from "./test-env.js";

/** A task approved on its branch, with the integration head still untouched. */
async function prepareApprovedTask(runtime: KernelRuntime) {
  const task = taskFile("task", { scope: ["task.txt"] });
  await runtime.store.writeTask(task);
  const ensured = await ensureTaskWorktree(runtime, task);
  if (ensured.error) throw new Error(ensured.error);
  fs.writeFileSync(path.join(ensured.path, "task.txt"), "task\n", "utf8");
  const commit = await commitAll(runtime.repo, ensured.path, "task work");
  if (!commit) throw new Error("no task commit");
  const tree = await treeSha(ensured.path);
  await runtime.store.appendRecord(
    recordStart({ slug: "task", step: "implement", base: ensured.startPoint }),
    {
      commit,
      tree,
      outcome: outcome({
        ending: { ending: "integrate" },
        summary: "implemented",
      }),
    },
  );
  await runtime.store.appendRecord(
    scriptMeta(1, "checks", { slug: "task", round: 1 }),
    {
      ok: true,
      checks: [],
    },
  );
  await runtime.store.appendRecord(
    recordStart({ slug: "task", step: "review" }),
    {
      commit,
      tree,
      outcome: outcome({
        ending: { ending: "integrate" },
        summary: "approved",
        verdict: "approve",
      }),
    },
  );
  return { task, branch: taskBranchName(runtime, "task"), commit };
}

describe("merge queue crash recovery", () => {
  it("completes the recorded merge after a crash between the ref move and the record", async () => {
    const { repo, goal } = setupFlowRepo({
      gates: [{ id: "red", command: "test -f never.txt" }],
    });
    try {
      const scope1 = await completesRecordedMergeAfterCrashPart1(repo, goal);
      await completesRecordedMergeAfterCrashPart2(scope1);
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("moves the integration ref to a planned commit recorded before the crash", async () => {
    const { repo, goal } = setupFlowRepo({
      gates: [{ id: "red", command: "test -f never.txt" }],
    });
    try {
      const runtime = await makeRuntime(repo, goal, {
        fake: new FakeHarness({ id: "fake" }),
      });
      const { branch } = await prepareApprovedTask(runtime);
      const head = await integrationHead(runtime);
      const scratch = await resetMergeScratch(runtime, head);
      repo.git(["merge", "--squash", branch], { cwd: scratch });
      await commitAll(runtime.repo, scratch, "planned merge");
      const planned = repo
        .git(["rev-parse", "HEAD"], { cwd: scratch })
        .stdout.trim();
      await removeMergeScratch(runtime);
      await runtime.store.startRecord({
        ...scriptMeta(1, "merge", { slug: "task", round: 1 }),
        commit: planned,
      });

      const result = await runDispatch(runtime, { ...noBound, iteration: 1 });
      expect(result.reason).toBe("boundary");

      const records = await runtime.store.listRecords();
      const state = derive(
        await runtime.store.listTasks(),
        records,
        runtime.configs.process.flows,
      );
      expect(state.tasks.task!.status).toBe("merged");
      expect(repo.git(["rev-parse", "factory/demo"]).stdout.trim()).toBe(
        planned,
      );
      expect(
        records.filter(
          (r) => r.slug === "task" && r.step === "merge" && r.ok === true,
        ).length,
      ).toBe(1);
    } finally {
      cleanupFlowRepo(repo);
    }
  });
});

async function completesRecordedMergeAfterCrashPart1(
  repo: ReturnType<typeof setupFlowRepo>["repo"],
  goal: string,
) {
  const runtime = await makeRuntime(repo, goal, {
    fake: new FakeHarness({ id: "fake" }),
  });
  const { branch } = await prepareApprovedTask(runtime);
  const checkout = runtime.paths.goalCheckout;
  repo.git(["merge", "--squash", branch], { cwd: checkout });
  repo.git(["commit", "-m", "manual merge"], { cwd: checkout });
  const mergeCommit = repo
    .git(["rev-parse", "HEAD"], { cwd: checkout })
    .stdout.trim();
  await runtime.store.startRecord({
    ...scriptMeta(1, "merge", { slug: "task", round: 1 }),
    commit: mergeCommit,
  });

  // The next launch always runs recovery first; it seals the interrupted
  // merge, and the merge queue must still recover the recorded commit.
  await recoverLaunch(runtime);
  const sealed = (await runtime.store.listRecords()).filter(
    (r) => r.slug === "task" && r.step === "merge",
  );
  expect(sealed).toHaveLength(1);
  expect(sealed[0]!.stop).toEqual({ kind: "infra", cause: "crash" });

  const result = await runDispatch(runtime, { ...noBound, iteration: 1 });
  expect(result.reason).toBe("boundary");

  const records = await runtime.store.listRecords();
  const state = derive(
    await runtime.store.listTasks(),
    records,
    runtime.configs.process.flows,
  );
  expect(state.tasks.task!.status).toBe("merged");
  expect(repo.git(["rev-parse", "factory/demo"]).stdout.trim()).toBe(
    mergeCommit,
  );
  expect(
    repo.git(["rev-list", "--count", "main..factory/demo"]).stdout.trim(),
  ).toBe("1");
  expect(
    records.filter(
      (r) => r.slug === "task" && r.step === "merge" && r.ok === true,
    ).length,
  ).toBe(1);

  return { records };
}

async function completesRecordedMergeAfterCrashPart2(
  scope: Awaited<ReturnType<typeof completesRecordedMergeAfterCrashPart1>>,
) {
  const { records } = scope;
  expect(
    records.filter((r) => r.slug === "task" && r.step === "merge-checks")
      .length,
  ).toBe(0);
}

describe("merge plan staleness", () => {
  it("detects a moved integration ref and a missing squash scratch", async () => {
    const { repo, goal } = setupFlowRepo();
    try {
      const runtime = await makeRuntime(repo, goal, {
        fake: new FakeHarness({ id: "fake" }),
      });
      const from = repo.git(["rev-parse", "HEAD"]).stdout.trim();
      fs.writeFileSync(path.join(repo.dir, "other.txt"), "other\n", "utf8");
      repo.commit("other", ["other.txt"]);
      const to = repo.git(["rev-parse", "HEAD"]).stdout.trim();
      repo.git(["update-ref", "refs/heads/stale-fixture-task", from]);
      const scratch = fs.mkdtempSync(path.join(repo.dir, "stale-scratch-"));
      const plan: MergePlan = {
        squashes: [{ paths: runtime.paths, scratch, head: from, commit: to }],
        scratches: new Map(),
        scratchSlot: 0,
        gateCwd: scratch,
        refMoves: [
          {
            repoRoot: runtime.paths.repoRoot,
            ref: "refs/heads/stale-fixture-task",
            from,
            to,
          },
        ],
        commit: to,
      };

      expect(await mergePlanStale(runtime, plan)).toBe(false);

      repo.git(["update-ref", "refs/heads/stale-fixture-task", to]);
      expect(await mergePlanStale(runtime, plan)).toBe(true);

      repo.git(["update-ref", "refs/heads/stale-fixture-task", from]);
      removeTreeSync(scratch);
      expect(await mergePlanStale(runtime, plan)).toBe(true);
    } finally {
      cleanupFlowRepo(repo);
    }
  });
});

function posixPath(...parts: string[]): string {
  return path.join(...parts).replace(/\\/g, "/");
}

function moverGateCommand(probe: GateProbe, moves: number): string {
  const counter = posixPath(probe.dir, "counter.txt");
  const indexFile = posixPath(probe.dir, "mover-index");
  const blobPrefix = posixPath(probe.dir, "mover-");
  return [
    `counter=${shellQuote(counter)}`,
    `n=$(cat "$counter" 2>/dev/null || printf 0)`,
    `n=$((n + 1))`,
    `printf '%s' "$n" > "$counter"`,
    `if [ "$n" -le ${moves} ]; then head=$(git rev-parse refs/heads/factory/demo)`,
    `export GIT_INDEX_FILE=${shellQuote(indexFile)}`,
    `rm -f "$GIT_INDEX_FILE"`,
    `git read-tree "$head"`,
    `printf 'mover-%s\n' "$n" > ${shellQuote(blobPrefix)}"$n".txt`,
    `blob=$(git hash-object -w ${shellQuote(blobPrefix)}"$n".txt)`,
    `git update-index --add --cacheinfo 100644,"$blob","mover-$n.txt"`,
    `tree=$(git write-tree)`,
    `commit=$(GIT_AUTHOR_NAME='Gate Mover' GIT_AUTHOR_EMAIL='gate-mover@example.com' GIT_COMMITTER_NAME='Gate Mover' GIT_COMMITTER_EMAIL='gate-mover@example.com' git commit-tree "$tree" -p "$head" -m "mover $n")`,
    `git update-ref refs/heads/factory/demo "$commit" "$head"`,
    `rm -f "$GIT_INDEX_FILE"`,
    `fi`,
    `exit 0`,
  ].join("; ");
}

function gateRuns(probe: GateProbe): number {
  try {
    const raw = fs
      .readFileSync(posixPath(probe.dir, "counter.txt"), "utf8")
      .trim();
    const runs = Number.parseInt(raw, 10);
    return Number.isFinite(runs) ? runs : 0;
  } catch {
    return 0;
  }
}

async function taskState(runtime: KernelRuntime) {
  const state = derive(
    await runtime.store.listTasks(),
    await runtime.store.listRecords(),
    runtime.configs.process.flows,
  );
  return state.tasks.task!;
}

describe("merge stale re-preparation", () => {
  it("re-prepares on the new head after a stale preparation and lands", async () => {
    const probe = makeGateProbe("merge-stale-");
    const { repo, goal } = setupFlowRepo({
      gates: [{ id: "mover", command: moverGateCommand(probe, 1) }],
    });
    try {
      const runtime = await makeRuntime(repo, goal, {
        fake: new FakeHarness({ id: "fake" }),
      });
      const { branch, commit, task } = await prepareApprovedTask(runtime);

      const result = await mergeTask(
        runtime,
        task,
        1,
        await taskState(runtime),
      );
      expect(result).toEqual({});
      expect(gateRuns(probe)).toBe(2);

      const records = await runtime.store.listRecords();
      expect(
        records.filter(
          (r) =>
            r.slug === "task" && r.step === "merge-checks" && r.ok === true,
        ),
      ).toHaveLength(2);
      const merges = records.filter(
        (r) => r.slug === "task" && r.step === "merge" && r.ok === true,
      );
      expect(merges).toHaveLength(1);

      const landed = repo.git(["rev-parse", "factory/demo"]).stdout.trim();
      const parent = repo.git(["rev-parse", "factory/demo^"]).stdout.trim();
      expect(merges[0]?.refMoves).toHaveLength(1);
      expect(merges[0]?.refMoves?.[0]?.from).toBe(parent);
      expect(merges[0]?.refMoves?.[0]?.to).toBe(landed);

      expect(repo.git(["show", "factory/demo:mover-1.txt"]).stdout).toContain(
        "mover-1",
      );
      expect(repo.git(["show", "factory/demo:task.txt"]).stdout).toContain(
        "task",
      );
      expect(repo.git(["rev-parse", branch]).stdout.trim()).toBe(commit);
    } finally {
      cleanupFlowRepo(repo);
      cleanupProbe(probe);
    }
  });

  it("goes infra after three preparations lose the integration head", async () => {
    const probe = makeGateProbe("merge-stale-");
    const { repo, goal } = setupFlowRepo({
      gates: [{ id: "mover", command: moverGateCommand(probe, 3) }],
    });
    try {
      const runtime = await makeRuntime(repo, goal, {
        fake: new FakeHarness({ id: "fake" }),
      });
      const { branch, commit, task } = await prepareApprovedTask(runtime);

      const result = await mergeTask(
        runtime,
        task,
        1,
        await taskState(runtime),
      );
      expect(result.infra?.kind).toBe("infra");
      expect(result.infra?.cause).toBe("integration-moved");
      expect(result.infra?.details).toContain(
        "lost the integration head 3 times",
      );
      expect(gateRuns(probe)).toBe(3);

      const records = await runtime.store.listRecords();
      expect(
        records.filter(
          (r) =>
            r.slug === "task" && r.step === "merge-checks" && r.ok === true,
        ),
      ).toHaveLength(3);
      expect(
        records.filter((r) => r.slug === "task" && r.step === "merge"),
      ).toHaveLength(0);

      expect(repo.git(["rev-parse", branch]).stdout.trim()).toBe(commit);
      for (const n of [1, 2, 3]) {
        expect(
          repo.git(["show", `factory/demo:mover-${n}.txt`]).stdout,
        ).toContain(`mover-${n}`);
      }
      const absent = repo.git(["show", "factory/demo:task.txt"], {
        allowFail: true,
      });
      expect(absent.code).not.toBe(0);
    } finally {
      cleanupFlowRepo(repo);
      cleanupProbe(probe);
    }
  });

  it("kept-land clears the steward's dead infra fault once the branch lands", async () => {
    const probe = makeGateProbe("merge-stale-");
    const { repo, goal } = setupFlowRepo({
      gates: [{ id: "mover", command: moverGateCommand(probe, 3) }],
    });
    try {
      const harness = new FakeHarness({ id: "fake" });
      scriptStallLeave(harness, ["task"]);
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      const { branch } = await prepareApprovedTask(runtime);
      const tip = repo.git(["rev-parse", branch]).stdout.trim();
      // The approved branch already contains the head, and a conflict park
      // hands it to the steward's no-agent path before kept-land retries it.
      await runtime.store.appendRecord(
        {
          iteration: 1,
          slug: "task",
          round: 1,
          step: "park",
          actor: "script",
          commit: tip,
        },
        { ok: true, cause: cause("conflict: task.txt") },
      );

      const result = await runDispatch(runtime, { ...noBound, iteration: 1 });

      expect(result.reason).toBe("boundary");
      expect(result.infraOutage).toBeUndefined();
      expect(gateRuns(probe)).toBe(4);
      const records = await runtime.store.listRecords();
      const state = derive(
        await runtime.store.listTasks(),
        records,
        runtime.configs.process.flows,
      );
      expect(state.tasks.task?.status).toBe("merged");
      expect(repo.git(["show", "factory/demo:task.txt"]).stdout).toContain(
        "task",
      );
      expect(
        records.filter(
          (r) =>
            r.slug === "task" &&
            r.step === "kept-land" &&
            r.ok === true &&
            r.commit !== undefined,
        ),
      ).toHaveLength(1);
    } finally {
      cleanupFlowRepo(repo);
      cleanupProbe(probe);
    }
  });

  it("a direct-ready approved task goes infra after three preparations lose the integration head", async () => {
    const probe = makeGateProbe("merge-stale-");
    const { repo, goal } = setupFlowRepo({
      gates: [{ id: "mover", command: moverGateCommand(probe, 3) }],
    });
    try {
      const runtime = await makeRuntime(repo, goal, {
        fake: new FakeHarness({ id: "fake" }),
      });
      await prepareApprovedTask(runtime);

      const result = await runDispatch(runtime, { ...noBound, iteration: 1 });

      expect(result.reason).toBe("infra");
      expect(result.infraOutage).toBe(false);
      expect(causeText(result.cause)).toContain("task: integration-moved");
      expect(gateRuns(probe)).toBe(3);
      const records = await runtime.store.listRecords();
      expect(
        records.filter((r) => r.slug === "task" && r.step === "merge"),
      ).toHaveLength(0);
      expect(
        records.some((r) => r.slug === "task" && r.step === "kept-land"),
      ).toBe(false);
      expect(
        repo.git(["show", "factory/demo:task.txt"], { allowFail: true }).code,
      ).not.toBe(0);
      const state = derive(
        await runtime.store.listTasks(),
        records,
        runtime.configs.process.flows,
      );
      expect(state.tasks.task?.status).not.toBe("merged");
    } finally {
      cleanupFlowRepo(repo);
      cleanupProbe(probe);
    }
  });
});
