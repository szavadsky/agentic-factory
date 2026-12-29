import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { derive } from "../../src/kernel/derive.js";
import { runDispatch } from "../../src/kernel/dispatch.js";
import { createDrainController } from "../../src/kernel/signals.js";
import { createFolderStore } from "../../src/kernel/store.js";
import type { StepRecord } from "../../src/kernel/types.js";
import { noBound } from "../helpers/consult-bound.js";
import { expectDispatch, recordsDirForGoal } from "./e2e-helpers.js";
import { task } from "./helpers.js";
import { ALPHA, setupRepo, silenceWarn } from "./resume-helpers.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  setupFlowRepo,
  whenTurn,
  writeTask,
} from "./s2-helpers.js";
import { outcome } from "./test-env.js";

const PLAN = `# Milestone 1 — files

## alpha
Create alpha.txt.
`;

interface LaunchScope {
  repo: ReturnType<typeof setupRepo>["repo"];
  goalDir: string;
  taskDir: string;
}

function implementRecords(records: readonly StepRecord[]): StepRecord[] {
  return records
    .filter(
      (record) =>
        record.slug === "alpha" &&
        record.step === "implement" &&
        record.actor === "agent",
    )
    .sort((a, b) => a.seq - b.seq);
}

function commitRecords(records: readonly StepRecord[]): StepRecord[] {
  return records.filter((record) => record.step === "commit");
}

async function recordsOf(goalDir: string): Promise<StepRecord[]> {
  return await createFolderStore(
    goalDir,
    undefined,
    {},
    undefined,
    recordsDirForGoal(goalDir),
  ).listRecords();
}

/** The aborted turn ended cancelled, committed its half-written file, and left a clean tree. */
function expectAbortedTurnCommitted(
  record: StepRecord,
  worktree: string,
  repo: LaunchScope["repo"],
  file: string,
  content: string,
): void {
  expect(record.endedAt).toBeDefined();
  expect(record.stop).toEqual({ kind: "cancelled" });
  expect(record.commit).toBeDefined();
  expect(
    repo
      .git(["show", `${record.commit}:${file}`], { cwd: worktree })
      .stdout.trim(),
  ).toBe(content.trim());
  expect(repo.git(["status", "--porcelain"], { cwd: worktree }).stdout).toBe(
    "",
  );
}

function scriptFirstLaunch(
  harness: FakeHarness,
  scope: LaunchScope,
  controller: ReturnType<typeof createDrainController>,
  interrupted: { worktree?: string },
): void {
  harness.script((req, ctx) => {
    fs.writeFileSync(path.join(scope.goalDir, "plan.md"), PLAN, "utf8");
    ctx.writeOutcome(outcome({ summary: "planned", decision: "continue" }));
    return fakeTurnResult(req);
  });
  harness.script((req, ctx) => {
    fs.writeFileSync(path.join(scope.taskDir, "alpha.md"), ALPHA, "utf8");
    ctx.writeOutcome(outcome({ summary: "filed" }));
    return fakeTurnResult(req);
  });
  harness.script(
    (req) => {
      interrupted.worktree = req.cwd;
      fs.writeFileSync(path.join(req.cwd!, "alpha.txt"), "half\n", "utf8");
      // The second signal aborts the in-flight turn; the harness reports the
      // kill it caused, exactly as an adapter does for a terminated child.
      controller.handleSignal("SIGINT");
      controller.handleSignal("SIGINT");
      return fakeTurnResult(req, { stop: { kind: "cancelled" } });
    },
    { when: whenTurn({ slug: "alpha", step: "implement" }) },
  );
}

function scriptFinishedRelaunch(harness: FakeHarness, worktree: string): void {
  harness.script(
    (req, ctx) => {
      expect(req.cwd).toBe(worktree);
      // The aborted turn's file is committed in the tree the relaunch reads.
      expect(fs.readFileSync(path.join(req.cwd!, "alpha.txt"), "utf8")).toBe(
        "half\n",
      );
      fs.writeFileSync(path.join(req.cwd!, "alpha.txt"), "alpha\n", "utf8");
      ctx.writeOutcome(
        outcome({
          ending: { ending: "integrate" },
          summary: "alpha finished",
          changeSummary: "add alpha.txt",
        }),
      );
      return fakeTurnResult(req);
    },
    { when: whenTurn({ slug: "alpha", step: "implement" }) },
  );
  harness.script(
    (req, ctx) => {
      ctx.writeOutcome(
        outcome({
          ending: { ending: "integrate" },
          summary: "alpha approved",
          verdict: "approve",
          changeSummary: "add alpha.txt",
        }),
      );
      return fakeTurnResult(req);
    },
    { when: whenTurn({ slug: "alpha", step: "review" }) },
  );
  harness.script((req, ctx) => {
    ctx.writeOutcome(outcome({ summary: "goal met", decision: "done" }));
    return fakeTurnResult(req);
  });
}

/** One CLI launch; the fake harness scripts the turns it serves. */
async function launch(
  repo: LaunchScope["repo"],
  harness: FakeHarness,
  controller: ReturnType<typeof createDrainController> | undefined,
  code: number,
): Promise<void> {
  await expectDispatch(code, ["run", "--repo", repo.dir, "--goal", "demo"], {
    harnesses: { fake: harness },
    ...(controller ? { signals: controller } : {}),
  });
}

describe("an operator abort commits the turn and ends its record", () => {
  it.skipIf(process.platform === "win32")(
    "commits the aborted turn's files; the relaunch finishes from the committed tree",
    async () => {
      const scope = setupRepo();
      const restoreWarn = silenceWarn();
      try {
        const controller = createDrainController(() => Promise.resolve());
        const harness = new FakeHarness({ id: "fake" });
        const interrupted: { worktree?: string } = {};
        scriptFirstLaunch(harness, scope, controller, interrupted);
        await launch(scope.repo, harness, controller, 130);

        const records = await recordsOf(scope.goalDir);
        const impl = implementRecords(records);
        expect(impl).toHaveLength(1);
        expectAbortedTurnCommitted(
          impl[0]!,
          interrupted.worktree!,
          scope.repo,
          "alpha.txt",
          "half\n",
        );
        expect(commitRecords(records).map((record) => record.commit)).toContain(
          impl[0]!.commit,
        );
        const state = derive(
          await createFolderStore(scope.goalDir, undefined, {}).listTasks(),
          records,
        );
        expect(state.tasks.alpha!.status).not.toBe("merged");

        const finish = new FakeHarness({ id: "fake" });
        scriptFinishedRelaunch(finish, interrupted.worktree!);
        await launch(scope.repo, finish, undefined, 0);

        const after = await recordsOf(scope.goalDir);
        const implAfter = implementRecords(after);
        expect(implAfter).toHaveLength(2);
        expect(implAfter[0]!.stop).toEqual({ kind: "cancelled" });
        expect(implAfter[0]!.commit).toBe(impl[0]!.commit);
        expect(implAfter[1]!.outcome?.ending).toEqual({ ending: "integrate" });
        expect(commitRecords(after).map((record) => record.commit)).toContain(
          implAfter[1]!.commit,
        );
        const store = createFolderStore(scope.goalDir, undefined, {});
        const final = derive(await store.listTasks(), after);
        expect(final.goal).toBe("done");
        expect(final.tasks.alpha!.status).toBe("merged");
      } finally {
        restoreWarn();
        scope.repo.cleanup();
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "commits and keeps the outcome when the abort lands after the harness delivered its result",
    async () => {
      const { repo, goal } = setupFlowRepo({
        limits: {},
      });
      const restoreWarn = silenceWarn();
      try {
        const controller = createDrainController(() => Promise.resolve());
        const harness = new FakeHarness({ id: "fake" });
        const worktree: { path?: string } = {};
        harness.script((req, ctx) => {
          worktree.path = req.cwd;
          fs.writeFileSync(
            path.join(req.cwd!, "partial.txt"),
            "half\n",
            "utf8",
          );
          ctx.writeOutcome(
            outcome({
              ending: { ending: "integrate" },
              summary: "delivered before the abort",
              changeSummary: "add partial.txt",
            }),
          );
          // The result is built and delivered; the abort reaches the kernel
          // after it and before the step settles.
          const result = fakeTurnResult(req);
          controller.handleSignal("SIGINT");
          controller.handleSignal("SIGINT");
          return result;
        });
        const runtime = await makeRuntime(repo, goal, { fake: harness });
        await writeTask(runtime, task("a", { scope: ["a-area"] }));
        const result = await runDispatch(runtime, {
          ...noBound,
          iteration: 1,
          signals: controller,
        });
        expect(result.reason).toBe("cancelled");
        const records = await runtime.store.listRecords();
        const implement = records.find(
          (record) => record.slug === "a" && record.step === "implement",
        );
        expect(implement?.endedAt).toBeDefined();
        expect(implement?.outcome?.ending).toEqual({ ending: "integrate" });
        expect(implement?.commit).toBeDefined();
        expect(
          repo
            .git(["show", `${implement!.commit}:partial.txt`], {
              cwd: worktree.path!,
            })
            .stdout.trim(),
        ).toBe("half");
        expect(
          repo.git(["status", "--porcelain"], { cwd: worktree.path! }).stdout,
        ).toBe("");
        const state = derive(
          await runtime.store.listTasks(),
          records,
          runtime.configs.process.flows,
        );
        expect(state.tasks.a!.status).not.toBe("merged");
      } finally {
        restoreWarn();
        cleanupFlowRepo(repo);
      }
    },
  );
});
