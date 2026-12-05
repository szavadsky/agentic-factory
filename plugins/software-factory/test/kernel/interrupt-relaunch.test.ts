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
import { ALPHA, RESUME_ASK, setupRepo, silenceWarn } from "./resume-helpers.js";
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

const BRANCH = "factory-task/demo/alpha";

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

/** Exactly one unended agent turn: alpha's implement at round 1, iteration 1. */
function expectInFlight(records: readonly StepRecord[], count: number): void {
  const impl = implementRecords(records);
  expect(impl).toHaveLength(count);
  const last = impl.at(-1)!;
  expect(last.endedAt).toBeUndefined();
  expect(last.step).toBe("implement");
  expect(last.round).toBe(1);
  expect(last.iteration).toBe(1);
}

/** The interrupted turn left no cancelled stop, no commit and no sealed turn. */
function expectInterruptedTurnUnsettled(
  record: StepRecord,
  worktree: string,
  tree: string,
): void {
  expect(record.endedAt).toBeUndefined();
  expect(record.stop).toBeUndefined();
  expect(record.commit).toBeUndefined();
  expect(fs.readFileSync(path.join(worktree, "alpha.txt"), "utf8")).toBe(tree);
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

function scriptResumedInterrupt(
  harness: FakeHarness,
  worktree: string,
  controller: ReturnType<typeof createDrainController>,
  prompt: { text?: string },
): void {
  harness.script(
    (req) => {
      prompt.text = req.prompt;
      expect(req.cwd).toBe(worktree);
      expect(fs.readFileSync(path.join(req.cwd!, "alpha.txt"), "utf8")).toBe(
        "half\n",
      );
      fs.writeFileSync(path.join(req.cwd!, "alpha.txt"), "second\n", "utf8");
      controller.handleSignal("SIGINT");
      controller.handleSignal("SIGINT");
      return fakeTurnResult(req, { stop: { kind: "cancelled" } });
    },
    { when: whenTurn({ slug: "alpha", step: "implement" }) },
  );
}

function scriptResumedFinish(
  harness: FakeHarness,
  worktree: string,
  prompt: { text?: string },
): void {
  harness.script(
    (req, ctx) => {
      prompt.text = req.prompt;
      expect(req.cwd).toBe(worktree);
      expect(fs.readFileSync(path.join(req.cwd!, "alpha.txt"), "utf8")).toBe(
        "second\n",
      );
      fs.writeFileSync(path.join(req.cwd!, "alpha.txt"), "alpha\n", "utf8");
      ctx.writeOutcome(
        outcome({ summary: "alpha finished", changeSummary: "add alpha.txt" }),
      );
      return fakeTurnResult(req);
    },
    { when: whenTurn({ slug: "alpha", step: "implement" }) },
  );
  harness.script(
    (req, ctx) => {
      ctx.writeOutcome(
        outcome({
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

async function interruptFirstLaunch(
  scope: LaunchScope,
): Promise<{ worktree: string }> {
  const controller = createDrainController(() => Promise.resolve());
  const harness = new FakeHarness({ id: "fake" });
  const interrupted: { worktree?: string } = {};
  scriptFirstLaunch(harness, scope, controller, interrupted);
  await launch(scope.repo, harness, controller, 130);
  const records = await recordsOf(scope.goalDir);
  expectInFlight(records, 1);
  expectInterruptedTurnUnsettled(
    implementRecords(records)[0]!,
    interrupted.worktree!,
    "half\n",
  );
  expect(commitRecords(records)).toEqual([]);
  expect(records.some((record) => record.stop?.kind === "cancelled")).toBe(
    false,
  );
  const state = derive(
    await createFolderStore(scope.goalDir, undefined, {}).listTasks(),
    records,
  );
  expect(state.tasks.alpha!.status).not.toBe("merged");
  return { worktree: interrupted.worktree! };
}

async function interruptSecondLaunch(
  scope: LaunchScope,
  worktree: string,
): Promise<void> {
  const controller = createDrainController(() => Promise.resolve());
  const harness = new FakeHarness({ id: "fake" });
  const prompt: { text?: string } = {};
  scriptResumedInterrupt(harness, worktree, controller, prompt);
  await launch(scope.repo, harness, controller, 130);
  expect(prompt.text).toContain(RESUME_ASK);
  expect(prompt.text).toContain(BRANCH);
  const records = await recordsOf(scope.goalDir);
  const impl = implementRecords(records);
  expect(impl).toHaveLength(2);
  // The first interruption was sealed as a free infrastructure crash, never a
  // cancelled turn and never with a commit.
  expect(impl[0]!.stop).toEqual({ kind: "infra", cause: "crash" });
  expect(impl[0]!.ok).toBe(false);
  expect(impl[0]!.commit).toBeUndefined();
  expectInFlight(records, 2);
  expectInterruptedTurnUnsettled(impl[1]!, worktree, "second\n");
  expect(commitRecords(records)).toEqual([]);
  expect(records.some((record) => record.stop?.kind === "cancelled")).toBe(
    false,
  );
}

describe("an operator interrupt leaves the turn in flight", () => {
  it("relaunches the interrupted turn in its worktree with the resume prompt, twice", async () => {
    const scope = setupRepo();
    const restoreWarn = silenceWarn();
    try {
      const first = await interruptFirstLaunch(scope);
      await interruptSecondLaunch(scope, first.worktree);
      const harness = new FakeHarness({ id: "fake" });
      const prompt: { text?: string } = {};
      scriptResumedFinish(harness, first.worktree, prompt);
      await launch(scope.repo, harness, undefined, 0);
      expect(prompt.text).toContain(RESUME_ASK);
      expect(prompt.text).toContain(BRANCH);
      const records = await recordsOf(scope.goalDir);
      const impl = implementRecords(records);
      expect(impl).toHaveLength(3);
      expect(impl[1]!.stop).toEqual({ kind: "infra", cause: "crash" });
      expect(impl[1]!.commit).toBeUndefined();
      const commits = commitRecords(records);
      // Every commit came after the resumed, settled turn: neither
      // interruption committed its partial tree.
      expect(commits.length).toBeGreaterThan(0);
      expect(commits.every((record) => record.seq > impl[2]!.seq)).toBe(true);
      expect(commits.some((record) => record.commit === impl[2]!.commit)).toBe(
        true,
      );
      expect(records.some((record) => record.stop?.kind === "cancelled")).toBe(
        false,
      );
      const store = createFolderStore(scope.goalDir, undefined, {});
      const state = derive(await store.listTasks(), records);
      expect(state.goal).toBe("done");
      expect(state.tasks.alpha!.status).toBe("merged");
    } finally {
      restoreWarn();
      scope.repo.cleanup();
    }
  }, 180_000);

  it("leaves a turn unsettled when the abort lands after the harness delivered its result", async () => {
    const { repo, goal } = setupFlowRepo({
      limits: {},
    });
    const restoreWarn = silenceWarn();
    try {
      const controller = createDrainController(() => Promise.resolve());
      const harness = new FakeHarness({ id: "fake" });
      const worktree: { path?: string; outcomePath?: string } = {};
      harness.script((req, ctx) => {
        worktree.path = req.cwd;
        worktree.outcomePath = req.outcomePath;
        fs.writeFileSync(path.join(req.cwd!, "partial.txt"), "half\n", "utf8");
        ctx.writeOutcome(
          outcome({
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
      expect(implement?.endedAt).toBeUndefined();
      expect(implement?.stop).toBeUndefined();
      expect(implement?.commit).toBeUndefined();
      expect(implement?.outcome).toBeUndefined();
      // The delivered file is dropped with the abandoned turn: a leftover
      // would rehydrate as the unended record's result.
      expect(fs.existsSync(worktree.outcomePath!)).toBe(false);
      expect(records.filter((record) => record.step === "commit")).toEqual([]);
      expect(records.some((record) => record.stop?.kind === "cancelled")).toBe(
        false,
      );
      const state = derive(
        await runtime.store.listTasks(),
        records,
        runtime.configs.process.flows,
      );
      expect(state.tasks.a!.status).not.toBe("merged");
      // The partial tree stays in its worktree for the relaunch to continue.
      expect(
        fs.readFileSync(path.join(worktree.path!, "partial.txt"), "utf8"),
      ).toBe("half\n");
    } finally {
      restoreWarn();
      cleanupFlowRepo(repo);
    }
  }, 60_000);
});
