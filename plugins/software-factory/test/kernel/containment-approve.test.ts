import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { runDispatch } from "../../src/kernel/dispatch.js";
import type { StepRecord } from "../../src/kernel/types.js";
import {
  settleApprovedBranch,
  taskRepoWorktrees,
} from "../../src/kernel/worktree.js";
import { createTmpRepo } from "../helpers/tmp-repo.js";
import { noBound } from "../helpers/consult-bound.js";
import { task } from "./helpers.js";
import {
  cleanupFlowRepo,
  scriptDecider,
  scriptStallLeave,
  whenTurn,
  writeTask,
} from "./s2-helpers.js";
import {
  runDispatchScenario,
  scriptReviewApprove,
} from "./scenario-helpers.js";
import {
  makeRepoSetRuntime,
  makeWorkspace,
  taskStateOf,
} from "./multirepo-landing-helpers.js";
import { outcome } from "./test-env.js";

function scriptImplement(harness: FakeHarness): void {
  harness.script((req, ctx) => {
    fs.writeFileSync(path.join(req.cwd!, "task.txt"), "task\n");
    ctx.writeOutcome(
      outcome({ summary: "implemented", changeSummary: "add task.txt" }),
    );
    return fakeTurnResult(req);
  });
}

describe("containment approve settle", () => {
  it.skipIf(process.platform === "win32")(
    "decider approve merges a diverged branch-switching turn's work onto the task branch",
    async () => {
      await runDispatchScenario({
        tasks: [task("task", { scope: ["task.txt", "qa.txt"] })],
        script: (harness, { repo }) => {
          scriptImplement(harness);
          harness.script((req, ctx) => {
            repo.git(["checkout", "-b", "rogue", "HEAD~1"], { cwd: req.cwd! });
            fs.writeFileSync(path.join(req.cwd!, "qa.txt"), "qa\n");
            ctx.writeOutcome(
              outcome({ summary: "qa done", changeSummary: "add qa.txt" }),
            );
            return fakeTurnResult(req);
          });
          scriptDecider(harness, {
            verdict: "approve",
            summary: "stale branch accepted; merge it in",
          });
          scriptReviewApprove(harness);
          scriptStallLeave(harness, ["task"]);
        },
        assert: ({ records, state, checkout }) => {
          const byKind = (kind: string) =>
            records.filter((r) => r.cause?.kind === kind);
          const steps = (step: string) =>
            records.filter((r) => r.step === step);
          expect(state.tasks.task!.status).toBe("merged");
          expect(fs.readFileSync(path.join(checkout, "task.txt"), "utf8")).toBe(
            "task\n",
          );
          expect(fs.readFileSync(path.join(checkout, "qa.txt"), "utf8")).toBe(
            "qa\n",
          );
          expect(byKind("containment")).toHaveLength(1);
          expect(steps("decide")).toHaveLength(1);
          expect(steps("decide")[0]!.outcome?.verdict).toBe("approve");
          expect(steps("park")).toHaveLength(0);
        },
      });
    },
    300_000,
  );

  it.skipIf(process.platform === "win32")(
    "decider approve of a diverged turn that conflicts on settle parks containment instead of merging",
    async () => {
      await runDispatchScenario({
        tasks: [task("task", { scope: ["task.txt"] })],
        script: (harness, { repo }) => {
          scriptImplement(harness);
          harness.script((req, ctx) => {
            repo.git(["checkout", "-b", "rogue", "HEAD~1"], { cwd: req.cwd! });
            fs.writeFileSync(path.join(req.cwd!, "task.txt"), "qa\n");
            ctx.writeOutcome(
              outcome({
                summary: "qa done",
                changeSummary: "rewrite task.txt",
              }),
            );
            return fakeTurnResult(req);
          });
          scriptReviewApprove(harness);
          scriptDecider(harness, {
            verdict: "approve",
            summary: "stale branch accepted",
          });
          scriptStallLeave(harness, ["task"]);
        },
        assert: ({ records, state, checkout }) => {
          const steps = (step: string) =>
            records.filter((r) => r.step === step);
          expect(state.tasks.task!.status).toBe("parked");
          expect(state.tasks.task!.cause?.kind).toBe("containment");
          expect(state.tasks.task!.cause?.detail).toContain("CONFLICT");
          expect(steps("decide")[0]!.outcome?.verdict).toBe("approve");
          expect(fs.existsSync(path.join(checkout, "task.txt"))).toBe(false);
        },
      });
    },
    300_000,
  );
});

describe("containment approve settle multi-repo", () => {
  interface MultiApproveContext {
    records: StepRecord[];
    state: Awaited<ReturnType<typeof taskStateOf>>;
    primaryCheckout: string;
    secondaryCheckout: string;
  }

  async function withMultiRepoApprove(
    switchIndexes: readonly (0 | 1)[],
    assert: (ctx: MultiApproveContext) => void,
    options?: { kernelLayout?: boolean },
  ): Promise<void> {
    const { projects, goal } = makeWorkspace(2, [
      { id: "green", command: "true" },
    ]);
    const harness = new FakeHarness({ id: "fake" });
    try {
      const runtime = await makeRepoSetRuntime(projects, goal, {
        fake: harness,
      });
      if (options?.kernelLayout) delete runtime.configs.repo.gitBackEnd;
      harness.script(
        async (req, ctx) => {
          const worktrees = await taskRepoWorktrees(runtime, "task");
          fs.writeFileSync(path.join(req.cwd!, "task.txt"), "task\n");
          fs.writeFileSync(path.join(worktrees[1]!.path, "sib.txt"), "sib\n");
          ctx.writeOutcome(
            outcome({
              summary: "implemented",
              changeSummary: "add task.txt and sib.txt",
            }),
          );
          return fakeTurnResult(req);
        },
        { when: whenTurn({ slug: "task", step: "implement" }) },
      );
      harness.script(
        async (req, ctx) => {
          const worktrees = await taskRepoWorktrees(runtime, "task");
          for (const index of switchIndexes) {
            const switchedPath = worktrees[index]!.path;
            projects[index]!.git(["checkout", "-b", "rogue", "HEAD~1"], {
              cwd: switchedPath,
            });
            fs.writeFileSync(path.join(switchedPath, "qa.txt"), "qa\n");
          }
          ctx.writeOutcome(
            outcome({ summary: "qa done", qa: { verdict: "accept" } }),
          );
          return fakeTurnResult(req);
        },
        { when: whenTurn({ slug: "task", step: "qa" }) },
      );
      scriptDecider(harness, {
        verdict: "approve",
        summary: "stale branch accepted; merge it in",
      });
      scriptReviewApprove(harness);
      scriptStallLeave(harness, ["task"]);
      await writeTask(
        runtime,
        task("task", { scope: ["task.txt", "sib.txt", "qa.txt"] }),
      );
      await runDispatch(runtime, { ...noBound, iteration: 1 });
      assert({
        records: await runtime.store.listRecords(),
        state: await taskStateOf(runtime, "task"),
        primaryCheckout: runtime.repoPaths[0]!.goalCheckout,
        secondaryCheckout: runtime.repoPaths[1]!.goalCheckout,
      });
    } finally {
      for (const repo of projects) cleanupFlowRepo(repo);
    }
  }

  function expectApprovedMerge(
    ctx: MultiApproveContext,
    switchedIndexes: readonly (0 | 1)[],
  ): void {
    const { records, state, primaryCheckout, secondaryCheckout } = ctx;
    const byKind = (kind: string) =>
      records.filter((r) => r.cause?.kind === kind);
    const steps = (step: string) => records.filter((r) => r.step === step);
    const checkouts = [primaryCheckout, secondaryCheckout];
    expect(state.status).toBe("merged");
    expect(
      fs.readFileSync(path.join(primaryCheckout, "task.txt"), "utf8"),
    ).toBe("task\n");
    expect(
      fs.readFileSync(path.join(secondaryCheckout, "sib.txt"), "utf8"),
    ).toBe("sib\n");
    for (const index of switchedIndexes) {
      expect(
        fs.readFileSync(path.join(checkouts[index]!, "qa.txt"), "utf8"),
      ).toBe("qa\n");
    }
    for (const index of [0, 1] as const) {
      if (switchedIndexes.includes(index)) continue;
      expect(fs.existsSync(path.join(checkouts[index]!, "qa.txt"))).toBe(false);
    }
    expect(byKind("containment")).toHaveLength(1);
    expect(steps("decide")).toHaveLength(1);
    expect(steps("decide")[0]!.outcome?.verdict).toBe("approve");
    expect(steps("park")).toHaveLength(0);
  }

  it.skipIf(process.platform === "win32")(
    "decider approve merges a primary-repo branch switch onto its task branch",
    async () => {
      await withMultiRepoApprove([0], (ctx) => expectApprovedMerge(ctx, [0]));
    },
    300_000,
  );

  it.skipIf(process.platform === "win32")(
    "decider approve merges a secondary-repo branch switch onto its task branch",
    async () => {
      await withMultiRepoApprove([1], (ctx) => expectApprovedMerge(ctx, [1]));
    },
    300_000,
  );

  it.skipIf(process.platform === "win32")(
    "decider approve merges both repos' branch switches on the repo-xml backend",
    async () => {
      await withMultiRepoApprove([0, 1], (ctx) =>
        expectApprovedMerge(ctx, [0, 1]),
      );
    },
    300_000,
  );

  it.skipIf(process.platform === "win32")(
    "kernel layout: decider approve merges a secondary-repo branch switch onto its task branch",
    async () => {
      await withMultiRepoApprove([1], (ctx) => expectApprovedMerge(ctx, [1]), {
        kernelLayout: true,
      });
    },
    300_000,
  );
});

describe("settleApprovedBranch failure cause", () => {
  // ~9 synchronous git spawns (createTmpRepo template + checkout/commit sequence)
  // at Windows spawn latency ~1.3s idle / ~10s under gate load exceed bun's 5s
  // default (solo run timed out at 5000ms inside createTmpRepo).
  it("reports the branch and local-change cause when the checkout is dirty", async () => {
    const repo = createTmpRepo();
    try {
      fs.writeFileSync(path.join(repo.dir, "a.txt"), "base\n");
      repo.git(["add", "a.txt"]);
      repo.git(["commit", "-m", "base"]);

      repo.git(["checkout", "-b", "task-b"]);
      fs.writeFileSync(path.join(repo.dir, "a.txt"), "task\n");
      repo.git(["add", "a.txt"]);
      repo.git(["commit", "-m", "task change"]);

      repo.git(["checkout", "main"]);
      repo.git(["checkout", "-b", "rogue"]);
      fs.writeFileSync(path.join(repo.dir, "a.txt"), "dirty\n");

      const cause = await settleApprovedBranch(repo.dir, "task-b");
      expect(cause).toContain("Your local changes");
      expect(cause).toContain("task-b");
      const head = repo
        .git(["rev-parse", "--abbrev-ref", "HEAD"])
        .stdout.trim();
      expect(head).toBe("rogue");
    } finally {
      repo.cleanup();
    }
  }, 120_000);
});
