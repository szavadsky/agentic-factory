import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { removeTreeSync } from "../../src/core/fs-retry.js";
import { commitAll } from "../../src/core/git/commit.js";
import { FakeHarness } from "../../src/harness/fake/index.js";
import { derive } from "../../src/kernel/derive.js";
import { runDevPipeline } from "../../src/kernel/dev-cicd.js";
import { DEV_PIPELINE_STEP } from "../../src/kernel/dev-cicd-types.js";
import { GATE_LEDGER_FILE } from "../../src/kernel/gate-identity-ledger-types.js";
import { judgeGoalHead } from "../../src/kernel/integrate/goal-head.js";
import { mergeTask } from "../../src/kernel/integrate/merge-task.js";
import { startTester } from "../../src/kernel/tester.js";
import type {
  ArtifactStore,
  KernelRuntime,
  StepRecord,
  TaskFile,
} from "../../src/kernel/types.js";
import { taskWorktreePath } from "../../src/kernel/worktree/names.js";
import { ensureTaskWorktree } from "../../src/kernel/worktree.js";
import { makeTmp } from "../helpers/tmp.js";
import { makeRuntime as makeSyntheticRuntime } from "./flaky-quarantine-setup.js";
import { task } from "./helpers.js";
import { cleanupFlowRepo, makeRuntime, setupFlowRepo } from "./s2-helpers.js";
import { outcome } from "./test-env.js";

/** The next `finish` of the named step throws once; the catch's finish then succeeds. */
function armFinishThrowOnce(
  store: ArtifactStore,
  step: string,
  message: string,
): void {
  const origStart = store.startRecord.bind(store);
  let armed = true;
  store.startRecord = (async (
    meta: Parameters<typeof store.startRecord>[0],
  ) => {
    const turn = await origStart(meta);
    if (meta.step === step && armed) {
      const origFinish = turn.finish.bind(turn);
      let first = true;
      turn.finish = (async (end: Parameters<typeof turn.finish>[0]) => {
        if (first) {
          first = false;
          armed = false;
          throw new Error(message);
        }
        return origFinish(end);
      }) as typeof turn.finish;
    }
    return turn;
  }) as typeof store.startRecord;
}

function expectInfraEnd(record: StepRecord, message: string): void {
  expect(record.endedAt).toBeDefined();
  expect(record.ok).toBe(false);
  expect(record.cause?.kind).toBe("infra");
  expect(record.cause?.detail).toContain(message);
  expect(record.stop?.kind).toBe("infra");
  if (record.stop?.kind !== "infra") throw new Error("expected infra stop");
  expect(record.stop.cause).toBe("crash");
  expect(record.stop.details).toContain(message);
}

async function prepareApprovedSingle(
  runtime: KernelRuntime,
  slug: string,
): Promise<TaskFile> {
  const file = task(slug);
  await runtime.store.writeTask(file);
  const ensured = await ensureTaskWorktree(runtime, file);
  if (ensured.error) throw new Error(ensured.error);
  fs.writeFileSync(path.join(ensured.path, `${slug}.txt`), `${slug}\n`, "utf8");
  await commitAll(runtime.repo, ensured.path, `${slug} work`);
  const base = {
    iteration: 1,
    slug,
    round: 1,
    actor: "agent" as const,
  };
  await runtime.store.appendRecord(
    { ...base, step: "implement" },
    {
      ok: true,
      outcome: outcome({
        ending: { ending: "integrate" },
        summary: "implemented",
      }),
    },
  );
  await runtime.store.appendRecord(
    { ...base, step: "review" },
    {
      ok: true,
      outcome: outcome({
        ending: { ending: "integrate" },
        summary: "approved",
        verdict: "approve",
      }),
    },
  );
  return file;
}

function taskStateOfSync(
  runtime: KernelRuntime,
  slug: string,
  records: StepRecord[],
  tasks: TaskFile[],
) {
  return derive(tasks, records, runtime.configs.process.flows).tasks[slug]!;
}

describe("record-closing catch wrappers end infra with the error", () => {
  it("tester gate-concern throw ends tester infra with the error", async () => {
    const { repo, goal } = setupFlowRepo({
      gates: [{ id: "slow", command: "true", tier: "slow" }],
    });
    try {
      const runtime = await makeRuntime(repo, goal, {
        fake: new FakeHarness({ id: "fake" }),
      });
      const message = "forced tester gate-concern boom";
      const origRead = runtime.store.readFile.bind(runtime.store);
      runtime.store.readFile = (async (rel: string) => {
        if (rel === GATE_LEDGER_FILE) throw new Error(message);
        return origRead(rel);
      }) as typeof runtime.store.readFile;
      const tester = await startTester(runtime, "steer");
      expect(tester).toBeDefined();
      const deadline = Date.now() + 30_000;
      while (true) {
        const done = (await runtime.store.listRecords()).some(
          (candidate) =>
            candidate.step === "tester" &&
            candidate.actor === "script" &&
            candidate.endedAt,
        );
        if (done) break;
        if (Date.now() > deadline) throw new Error("tester never finished");
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      await tester!.stop();
      const record = (await runtime.store.listRecords()).find(
        (candidate) =>
          candidate.step === "tester" && candidate.actor === "script",
      );
      expect(record).toBeDefined();
      expectInfraEnd(record!, message);
      expect(record!.outcome).toBeUndefined();
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("dev-pipeline outer throw ends dev-pipeline infra with the error", async () => {
    const root = makeTmp("factory-finish-catch-dev-");
    try {
      const goalDir = path.join(root, "goal");
      const recordsDir = path.join(root, "records");
      const runtime = makeSyntheticRuntime(root, goalDir, recordsDir, []);
      runtime.configs.repo.devPipeline = ["echo ok"];
      await runtime.store.ensureLayout();
      await runtime.store.writeTask(task("task-a"));
      fs.mkdirSync(taskWorktreePath(runtime, "task-a"), { recursive: true });
      const message = "forced dev-pipeline boom";
      armFinishThrowOnce(runtime.store, DEV_PIPELINE_STEP, message);
      const result = await runDevPipeline(
        runtime,
        1,
        {
          concernSeq: 1,
          slug: "task-a",
          step: "implement",
          kind: "failing",
          summary: "suite red",
        },
        await runtime.store.listTasks(),
      );
      expect(result.ok).toBe(false);
      expect(result.error).toContain(message);
      expect(result.record.step).toBe(DEV_PIPELINE_STEP);
      expectInfraEnd(result.record, message);
    } finally {
      removeTreeSync(root);
    }
  });

  it("settle merge-checks throw ends merge-checks infra and rethrows", async () => {
    const { repo, goal } = setupFlowRepo({
      gates: [{ id: "fast", command: "true" }],
    });
    try {
      const runtime = await makeRuntime(repo, goal, {
        fake: new FakeHarness({ id: "fake" }),
      });
      const file = await prepareApprovedSingle(runtime, "alpha");
      const state = taskStateOfSync(
        runtime,
        "alpha",
        await runtime.store.listRecords(),
        await runtime.store.listTasks(),
      );
      const message = "forced settle boom";
      armFinishThrowOnce(runtime.store, "merge-checks", message);
      const err = await mergeTask(runtime, file, 1, state).then(
        () => null,
        (caught: unknown) => caught,
      );
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toContain(message);
      const record = (await runtime.store.listRecords()).find(
        (candidate) =>
          candidate.step === "merge-checks" && candidate.slug === "alpha",
      );
      expect(record).toBeDefined();
      expectInfraEnd(record!, message);
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("goal-head scratch throw ends goal-head infra and rethrows", async () => {
    const { repo, goal } = setupFlowRepo({
      gates: [{ id: "fast", command: "true" }],
    });
    try {
      const runtime = await makeRuntime(repo, goal, {
        fake: new FakeHarness({ id: "fake" }),
      });
      const message = "forced goal-head boom";
      armFinishThrowOnce(runtime.store, "goal-head", message);
      const err = await judgeGoalHead(
        runtime,
        1,
        await runtime.store.listRecords(),
      ).then(
        () => null,
        (caught: unknown) => caught,
      );
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toContain(message);
      const record = (await runtime.store.listRecords()).find(
        (candidate) => candidate.step === "goal-head",
      );
      expect(record).toBeDefined();
      expectInfraEnd(record!, message);
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("land rollback throw ends merge infra and rethrows", async () => {
    const { repo, goal } = setupFlowRepo({
      gates: [{ id: "fast", command: "true" }],
    });
    try {
      const runtime = await makeRuntime(repo, goal, {
        fake: new FakeHarness({ id: "fake" }),
      });
      const file = await prepareApprovedSingle(runtime, "alpha");
      const state = taskStateOfSync(
        runtime,
        "alpha",
        await runtime.store.listRecords(),
        await runtime.store.listTasks(),
      );
      const message = "forced land rollback boom";
      const origStart = runtime.store.startRecord.bind(runtime.store);
      let armed = true;
      runtime.store.startRecord = (async (
        meta: Parameters<typeof runtime.store.startRecord>[0],
      ) => {
        const turn = await origStart(meta);
        if (meta.step === "merge" && armed) {
          // An outside commit moves the integration head after the squash, so
          // the land's ref move fails and the rollback path runs.
          const checkout = runtime.paths.goalCheckout;
          fs.writeFileSync(
            path.join(checkout, "outside.txt"),
            `outside ${Date.now()}\n`,
            "utf8",
          );
          repo.git(["add", "-A"], { cwd: checkout });
          repo.git(["commit", "-m", "outside commit"], { cwd: checkout });
          const origFinish = turn.finish.bind(turn);
          let first = true;
          turn.finish = (async (end: Parameters<typeof turn.finish>[0]) => {
            if (first) {
              first = false;
              armed = false;
              throw new Error(message);
            }
            return origFinish(end);
          }) as typeof turn.finish;
        }
        return turn;
      }) as typeof runtime.store.startRecord;
      const err = await mergeTask(runtime, file, 1, state).then(
        () => null,
        (caught: unknown) => caught,
      );
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toContain(message);
      const record = (await runtime.store.listRecords()).find(
        (candidate) => candidate.step === "merge" && candidate.slug === "alpha",
      );
      expect(record).toBeDefined();
      expectInfraEnd(record!, message);
    } finally {
      cleanupFlowRepo(repo);
    }
  });
});
