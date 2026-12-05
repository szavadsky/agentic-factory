import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { derive } from "../../src/kernel/derive.js";
import { runDispatch } from "../../src/kernel/dispatch.js";
import { attemptStewardMerge } from "../../src/kernel/steward/merge.js";
import {
  containmentSnapshot,
  containmentViolation,
  ensureTaskWorktree,
} from "../../src/kernel/worktree.js";
import { noBound } from "../helpers/consult-bound.js";
import { task } from "./helpers.js";
import {
  makeRepoSetRuntime,
  makeWorkspace,
} from "./multirepo-landing-helpers.js";
import {
  cleanupFlowRepo,
  goalCheckout,
  makeRuntime,
  setupFlowRepo,
  whenTurn,
  writeTask,
} from "./s2-helpers.js";
import { outcome } from "./test-env.js";

function registerDeliveryStatusRegression(): void {
  it("does not park or record an incident on a concurrent boundary write to delivery-status.md", async () => {
    const { repo, goal, goalDir } = setupFlowRepo();
    try {
      const harness = new FakeHarness({ id: "fake" });
      harness.script(
        (req, ctx) => {
          fs.writeFileSync(
            path.join(goalDir, "delivery-status.md"),
            "- Alpha — satisfied: done\n",
            "utf8",
          );
          fs.mkdirSync(path.join(goalDir, "epics/alpha"), { recursive: true });
          fs.writeFileSync(
            path.join(goalDir, "epics/alpha/delivery-status.md"),
            "- Alpha — satisfied: done\n",
            "utf8",
          );
          fs.writeFileSync(path.join(req.cwd!, "task.txt"), "task\n", "utf8");
          ctx.writeOutcome(
            outcome({ summary: "implemented", changeSummary: "add task.txt" }),
          );
          return fakeTurnResult(req);
        },
        { when: whenTurn({ slug: "task", step: "implement" }) },
      );
      harness.script(
        (req, ctx) => {
          ctx.writeOutcome(
            outcome({
              summary: "approved",
              verdict: "approve",
              changeSummary: "add task.txt",
            }),
          );
          return fakeTurnResult(req);
        },
        { when: whenTurn({ slug: "task", step: "review" }) },
      );

      const runtime = await makeRuntime(repo, goal, { fake: harness });
      await writeTask(runtime, task("task", { scope: ["task.txt"] }));
      const result = await runDispatch(runtime, { ...noBound, iteration: 1 });
      expect(result.reason).toBe("boundary");

      const records = await runtime.store.listRecords();
      const state = derive(
        await runtime.store.listTasks(),
        records,
        runtime.configs.process.flows,
      );
      expect(state.tasks.task!.status).toBe("merged");
      expect(records.filter((r) => r.step === "park")).toHaveLength(0);
      expect(records.filter((r) => r.step === "containment")).toHaveLength(0);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);

  it("does not park steward settle on a concurrent delivery-status.md write", async () => {
    const { repo, goal, goalDir } = setupFlowRepo();
    try {
      const harness = new FakeHarness({ id: "fake" });
      harness.script(
        (req, ctx) => {
          fs.writeFileSync(
            path.join(goalDir, "delivery-status.md"),
            "- Alpha — satisfied: done\n",
            "utf8",
          );
          fs.writeFileSync(
            path.join(req.cwd!, "shared.txt"),
            "resolved\n",
            "utf8",
          );
          ctx.writeOutcome(outcome({ summary: "resolved merge" }));
          return fakeTurnResult(req);
        },
        { when: whenTurn({ slug: "task", step: "steward" }) },
      );

      const runtime = await makeRuntime(repo, goal, { fake: harness });
      const checkout = goalCheckout(repo, goal);
      fs.writeFileSync(path.join(checkout, "shared.txt"), "base\n", "utf8");
      repo.git(["add", "shared.txt"], { cwd: checkout });
      repo.git(["commit", "-m", "checkout change"], { cwd: checkout });

      const file = task("task", { scope: ["shared.txt"] });
      await writeTask(runtime, file);
      const ensured = await ensureTaskWorktree(runtime, file);
      // Diverge the task branch from the checkout commit on shared.txt so
      // attemptStewardMerge enters the steward turn and runs stewardSettle.
      repo.git(["reset", "--hard", "HEAD~1"], { cwd: ensured.path });
      fs.writeFileSync(path.join(ensured.path, "shared.txt"), "task\n", "utf8");
      repo.git(["add", "shared.txt"], { cwd: ensured.path });
      repo.git(["commit", "-m", "task edit"], { cwd: ensured.path });

      const state = derive(
        await runtime.store.listTasks(),
        await runtime.store.listRecords(),
        runtime.configs.process.flows,
      );
      const attempt = await attemptStewardMerge(
        runtime,
        file,
        await runtime.store.listRecords(),
        1,
        state.tasks.task!,
        undefined,
        { slug: "task", kind: "conflict" },
      );
      expect(attempt.ok).toBe(true);
      const records = await runtime.store.listRecords();
      expect(records.filter((r) => r.step === "containment")).toHaveLength(0);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);
}

function registerFastForwardRegression(): void {
  it("records one outside-change incident per surface without parking on operator fast-forward, with equal stable details", async () => {
    const { repo, goal } = setupFlowRepo({
      semaphores: [{ name: "overall", max: 2 }],
      limits: { overallSemaphore: "overall" },
    });
    try {
      const checkout = goalCheckout(repo, goal);
      const harness = new FakeHarness({ id: "fake" });
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      const alpha = task("alpha", { scope: ["alpha.txt"] });
      const beta = task("beta", { scope: ["beta.txt"] });
      await writeTask(runtime, alpha);
      await writeTask(runtime, beta);
      const alphaWt = await ensureTaskWorktree(runtime, alpha);
      const betaWt = await ensureTaskWorktree(runtime, beta);

      const alphaSnap = await containmentSnapshot(runtime, alphaWt.path);
      const betaSnap = await containmentSnapshot(runtime, betaWt.path);

      // Operator creates a commit directly on the goal branch and fast-forwards
      // the integration checkout without touching the main repo checkout.
      const tempWt = `${checkout}-ff`;
      repo.git([
        "worktree",
        "add",
        "--detach",
        tempWt,
        runtime.paths.integrationBranch,
      ]);
      fs.writeFileSync(path.join(tempWt, "promoted.txt"), "promoted\n", "utf8");
      repo.git(["add", "promoted.txt"], { cwd: tempWt });
      repo.git(["commit", "-m", "operator promotion"], { cwd: tempWt });
      const promotedSha = repo
        .git(["rev-parse", "HEAD"], { cwd: tempWt })
        .stdout.trim();
      repo.git(["worktree", "remove", "--force", tempWt]);
      repo.git(["merge", "--ff-only", promotedSha], { cwd: checkout });

      expect(
        await containmentViolation(
          runtime,
          alphaWt.path,
          alphaWt.branch,
          alphaSnap,
        ),
      ).toBeUndefined();
      expect(
        await containmentViolation(
          runtime,
          betaWt.path,
          betaWt.branch,
          betaSnap,
        ),
      ).toBeUndefined();

      const incidents = (await runtime.store.listRecords()).filter(
        (r) => r.step === "containment",
      );
      expect(incidents).toHaveLength(2);
      expect(incidents[0]!.slug).toBe("alpha");
      expect(incidents[1]!.slug).toBe("beta");
      expect(incidents[0]!.cause?.kind).toBe("outside-change");
      expect(incidents[1]!.cause?.kind).toBe("outside-change");
      expect(incidents[0]!.cause?.detail).toContain(checkout);
      expect(incidents[0]!.cause?.detail).toContain(promotedSha.slice(0, 10));
      expect(incidents[0]!.cause?.detail).not.toContain("; ");
      expect(incidents[0]!.cause?.detail).toBe(incidents[1]!.cause?.detail);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);
}

function registerSecondaryRepoRefMovesRegression(): void {
  it("explains secondary-repo merge and intent refMoves without parking or incidents, and leaves one incident per unexplained surface", async () => {
    const workspace = makeWorkspace(2, [
      { id: "readme", command: "test -f README.md" },
    ]);
    try {
      const runtime = await makeRepoSetRuntime(
        workspace.projects,
        workspace.goal,
      );
      const file = task("alpha");
      const ensured = await ensureTaskWorktree(runtime, file);
      const primaryPaths = runtime.repoPaths[0]!;
      const siblingPaths = runtime.repoPaths[1]!;

      const snapshot = await containmentSnapshot(runtime, ensured.path);
      const primaryBefore = workspace.projects[0]!.git(["rev-parse", "HEAD"], {
        cwd: primaryPaths.goalCheckout,
      }).stdout.trim();
      const siblingBefore = workspace.projects[1]!.git(["rev-parse", "HEAD"], {
        cwd: siblingPaths.goalCheckout,
      }).stdout.trim();

      // A merge record whose `commit` names only the primary squash commit,
      // while `refMoves` names both primary and secondary `to` commits.
      workspace.projects[0]!.git(["commit", "--allow-empty", "-m", "m1"], {
        cwd: primaryPaths.goalCheckout,
      });
      const primaryAfter = workspace.projects[0]!.git(["rev-parse", "HEAD"], {
        cwd: primaryPaths.goalCheckout,
      }).stdout.trim();
      workspace.projects[1]!.git(["commit", "--allow-empty", "-m", "m2"], {
        cwd: siblingPaths.goalCheckout,
      });
      const siblingAfter = workspace.projects[1]!.git(["rev-parse", "HEAD"], {
        cwd: siblingPaths.goalCheckout,
      }).stdout.trim();

      await runtime.store.appendRecord(
        {
          iteration: 1,
          slug: "other",
          step: "merge",
          round: 1,
          actor: "script",
        },
        {
          ok: true,
          commit: primaryAfter,
          refMoves: [
            {
              repoRoot: primaryPaths.repoRoot,
              ref: `refs/heads/${primaryPaths.integrationBranch}`,
              from: primaryBefore,
              to: primaryAfter,
            },
            {
              repoRoot: siblingPaths.repoRoot,
              ref: `refs/heads/${siblingPaths.integrationBranch}`,
              from: siblingBefore,
              to: siblingAfter,
            },
          ],
        },
      );

      expect(
        await containmentViolation(
          runtime,
          ensured.path,
          ensured.branch,
          snapshot,
        ),
      ).toBeUndefined();
      expect(
        (await runtime.store.listRecords()).filter(
          (r) => r.step === "containment",
        ),
      ).toHaveLength(0);

      // An intent record's refMoves[].to also explains a secondary-repo move.
      const snapshotIntent = await containmentSnapshot(runtime, ensured.path);
      workspace.projects[1]!.git(["commit", "--allow-empty", "-m", "i2"], {
        cwd: siblingPaths.goalCheckout,
      });
      const intentAfter = workspace.projects[1]!.git(["rev-parse", "HEAD"], {
        cwd: siblingPaths.goalCheckout,
      }).stdout.trim();
      await runtime.store.appendRecord(
        {
          iteration: 1,
          slug: "s1",
          step: "intent",
          round: 1,
          actor: "agent",
        },
        {
          ok: true,
          refMoves: [
            {
              repoRoot: siblingPaths.repoRoot,
              ref: `refs/heads/${siblingPaths.integrationBranch}`,
              from: siblingAfter,
              to: intentAfter,
            },
          ],
        },
      );
      expect(
        await containmentViolation(
          runtime,
          ensured.path,
          ensured.branch,
          snapshotIntent,
        ),
      ).toBeUndefined();
      expect(
        (await runtime.store.listRecords()).filter(
          (r) => r.step === "containment",
        ),
      ).toHaveLength(0);

      // Now move both integration checkouts without an explaining record:
      // no park, and one separate outside-change incident per surface.
      const snapshot2 = await containmentSnapshot(runtime, ensured.path);
      workspace.projects[0]!.git(["commit", "--allow-empty", "-m", "ff1"], {
        cwd: primaryPaths.goalCheckout,
      });
      const ffPrimary = workspace.projects[0]!.git(["rev-parse", "HEAD"], {
        cwd: primaryPaths.goalCheckout,
      }).stdout.trim();
      workspace.projects[1]!.git(["commit", "--allow-empty", "-m", "ff2"], {
        cwd: siblingPaths.goalCheckout,
      });
      const ffSibling = workspace.projects[1]!.git(["rev-parse", "HEAD"], {
        cwd: siblingPaths.goalCheckout,
      }).stdout.trim();

      expect(
        await containmentViolation(
          runtime,
          ensured.path,
          ensured.branch,
          snapshot2,
        ),
      ).toBeUndefined();
      const incidents = (await runtime.store.listRecords()).filter(
        (r) => r.step === "containment",
      );
      expect(incidents).toHaveLength(2);
      expect(incidents.every((r) => r.cause?.kind === "outside-change")).toBe(
        true,
      );
      expect(incidents[0]!.cause?.detail).toContain(primaryPaths.goalCheckout);
      expect(incidents[0]!.cause?.detail).toContain(ffPrimary.slice(0, 10));
      expect(incidents[0]!.cause?.detail).not.toContain("; ");
      expect(incidents[1]!.cause?.detail).toContain(siblingPaths.goalCheckout);
      expect(incidents[1]!.cause?.detail).toContain(ffSibling.slice(0, 10));
      expect(incidents[1]!.cause?.detail).not.toContain("; ");

      // Switching the task worktree off its branch still parks containment.
      workspace.projects[1]!.git(["checkout", "-b", "rogue"], {
        cwd: ensured.repos[1]!.path,
      });
      const branchBreach = await containmentViolation(
        runtime,
        ensured.path,
        ensured.branch,
        snapshot2,
      );
      expect(branchBreach).toContain("not the task branch");
      expect(branchBreach).toContain(ensured.repos[1]!.path);
    } finally {
      for (const repo of workspace.projects) cleanupFlowRepo(repo);
    }
  }, 60_000);
}

describe("containment own-surface attribution", () => {
  registerDeliveryStatusRegression();
  registerFastForwardRegression();
  registerSecondaryRepoRefMovesRegression();
});
