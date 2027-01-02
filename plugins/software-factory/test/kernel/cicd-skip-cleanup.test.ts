import { afterEach, describe, expect, it } from "bun:test";
import { FakeHarness } from "../../src/harness/fake/index.js";
import { readRepairIndex } from "../../src/kernel/cicd-repair-index.js";
import {
  settleCicdSkips,
  skipAndOpenRepair,
} from "../../src/kernel/cicd-repair.js";
import {
  SKIP_EXCEPT_ENV,
  SKIP_TESTS_ENV,
  readSkips,
  skipListPath,
  skippedTestFiles,
} from "../../src/kernel/cicd-skip.js";
import { derive } from "../../src/kernel/derive.js";
import { syncTaskBranch } from "../../src/kernel/flow-sync.js";
import { scriptMeta } from "../../src/kernel/record.js";
import type {
  KernelRuntime,
  OpenDevCicdConcern,
} from "../../src/kernel/types.js";
import {
  ensureTaskWorktree,
  integrationHead,
} from "../../src/kernel/worktree.js";
import { commitIn } from "./base-sync-helpers.js";
import { task } from "./helpers.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  setupFlowRepo,
  writeTask,
} from "./s2-helpers.js";

const TEST_FILE = "suite/a.test.ts";

describe("merged repair retirement", () => {
  const reposToClean: ReturnType<typeof setupFlowRepo>["repo"][] = [];

  afterEach(() => {
    while (reposToClean.length > 0) cleanupFlowRepo(reposToClean.pop()!);
  });

  function concern(seq: number): OpenDevCicdConcern {
    return {
      concernSeq: seq,
      slug: "dev-1",
      step: "implement",
      kind: "flaky",
      summary: "flaky",
    };
  }

  async function mergeRepair(
    runtime: KernelRuntime,
    repo: ReturnType<typeof setupFlowRepo>["repo"],
    repairSlug: string,
  ): Promise<void> {
    const from = await integrationHead(runtime);
    const to = await commitIn(
      repo,
      runtime.paths.goalCheckout,
      TEST_FILE,
      "// fixed\n",
      "repair fix",
    );
    await runtime.store.appendRecord(
      scriptMeta(1, "merge", { slug: repairSlug }),
      {
        ok: true,
        commit: to,
        refMoves: [
          {
            repoRoot: runtime.paths.repoRoot,
            ref: `refs/heads/${runtime.paths.integrationBranch}`,
            from,
            to,
          },
        ],
      },
    );
  }

  async function runtimeState(runtime: KernelRuntime) {
    return derive(
      await runtime.store.listTasks(),
      await runtime.store.listRecords(),
      runtime.configs.process.flows,
    );
  }

  it("keeps a requested skip while a live tree lacks the fix, then retires it and gates a recurrence", async () => {
    const { repo, goal } = setupFlowRepo({
      semaphores: [{ name: "overall", max: 2 }],
      limits: { overallSemaphore: "overall" },
    });
    reposToClean.push(repo);
    const runtime = await makeRuntime(repo, goal, {
      fake: new FakeHarness({ id: "fake" }),
    });
    const devTask = task("dev-1");
    await writeTask(runtime, devTask);
    const ensured = await ensureTaskWorktree(runtime, devTask);
    expect(ensured.error).toBeUndefined();

    const first = await skipAndOpenRepair(
      runtime,
      concern(1),
      [TEST_FILE],
      "a flakes",
    );
    await mergeRepair(runtime, repo, first);
    const state = await runtimeState(runtime);
    expect(state.tasks[first]?.status).toBe("merged");
    await settleCicdSkips(runtime, state);
    expect(readSkips(runtime.store.goalDir)).toEqual([]);
    expect(
      (await readRepairIndex(runtime.store)).repairs.map(
        (entry) => entry.repairSlug,
      ),
    ).toEqual([first]);

    const again = await skipAndOpenRepair(
      runtime,
      concern(2),
      [TEST_FILE],
      "a flakes again",
    );
    expect(again).toBe(first);
    await settleCicdSkips(runtime, await runtimeState(runtime));
    expect(readSkips(runtime.store.goalDir)).toEqual([
      {
        tests: [TEST_FILE],
        cause: "a flakes again",
        concernSeq: 2,
        repairSlug: first,
        requestedAfterMerge: true,
      },
    ]);

    const synced = await syncTaskBranch(
      runtime,
      { iteration: 1, slug: "dev-1", round: 1, revision: 0 },
      ensured,
    );
    expect(synced.kind).toBe("ready");
    await settleCicdSkips(runtime, await runtimeState(runtime));
    expect(readSkips(runtime.store.goalDir)).toEqual([]);
    expect((await readRepairIndex(runtime.store)).repairs).toEqual([]);

    const recurrence = await skipAndOpenRepair(
      runtime,
      concern(3),
      [TEST_FILE],
      "a flakes truly again",
    );
    expect(recurrence).not.toBe(first);
    expect(recurrence).toBe("cicd-repair-2");
    expect(readSkips(runtime.store.goalDir)).toEqual([
      {
        tests: [TEST_FILE],
        cause: "a flakes truly again",
        concernSeq: 3,
        repairSlug: recurrence,
      },
    ]);
    const skipEnv = {
      [SKIP_TESTS_ENV]: skipListPath(runtime.store.goalDir),
      [SKIP_EXCEPT_ENV]: recurrence,
    };
    expect(skippedTestFiles(skipEnv)).toEqual([]);
    expect(
      skippedTestFiles({
        [SKIP_TESTS_ENV]: skipListPath(runtime.store.goalDir),
      }),
    ).toEqual([TEST_FILE]);
    expect(
      (await readRepairIndex(runtime.store)).repairs.map(
        (entry) => entry.repairSlug,
      ),
    ).toEqual([recurrence]);
  });

  it("retires a merged repair once no live tree remains and opens a fresh repair for a recurrence", async () => {
    const { repo, goal } = setupFlowRepo({
      semaphores: [{ name: "overall", max: 2 }],
      limits: { overallSemaphore: "overall" },
    });
    reposToClean.push(repo);
    const runtime = await makeRuntime(repo, goal, {
      fake: new FakeHarness({ id: "fake" }),
    });
    await writeTask(runtime, task("dev-1"));

    const first = await skipAndOpenRepair(
      runtime,
      concern(1),
      [TEST_FILE],
      "a flakes",
    );
    await mergeRepair(runtime, repo, first);
    await settleCicdSkips(runtime, await runtimeState(runtime));
    expect(readSkips(runtime.store.goalDir)).toEqual([]);
    expect((await readRepairIndex(runtime.store)).repairs).toEqual([]);

    const again = await skipAndOpenRepair(
      runtime,
      concern(2),
      [TEST_FILE],
      "a flakes again",
    );
    expect(again).toBe("cicd-repair-2");
    expect(readSkips(runtime.store.goalDir)).toEqual([
      {
        tests: [TEST_FILE],
        cause: "a flakes again",
        concernSeq: 2,
        repairSlug: again,
      },
    ]);
  });
});
