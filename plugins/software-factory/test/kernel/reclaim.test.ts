import { describe, expect, it, spyOn } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  launchScratchRoot,
  makeLaunchScratchDir,
} from "../../src/core/launch-scratch.js";
import { SCRATCH_OWNER_FILE } from "../../src/core/scratch-owner.js";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { LaunchBaseline } from "../../src/kernel/agent/launch-baseline.js";
import { loadConfigs, resolveGoalPaths } from "../../src/kernel/config.js";
import { runGoal } from "../../src/kernel/launch.js";
import {
  createLaunchScratchRoot,
  removeLaunchScratchRoot,
} from "../../src/kernel/launch-scratch.js";
import { PLAN_CHECK_STEP } from "../../src/kernel/plan-check.js";
import { goalPlan } from "../../src/kernel/plan-file.js";
import { cancelPlanNamed } from "../../src/kernel/pm/reconcile.js";
import { cancelRoutes } from "../../src/kernel/pm/validation.js";
import {
  reclaimTaskTree,
  sweepWorktrees,
  taskWorktreesRoot,
} from "../../src/kernel/worktree.js";
import { testPriceSource } from "../helpers/price-source.js";
import { makeTmp } from "../helpers/tmp.js";
import { terminalRecord } from "./drive-action.js";
import {
  cleanup,
  type E2EGoal,
  makeGoal,
  simpleTask,
  writeTask as writeGoalTask,
  writePlan,
} from "./e2e-helpers.js";
import { withKernelRoleFallbacks } from "./fake-defaults.js";
import { deriveState, task } from "./helpers.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  setupFlowRepo,
  whenTurn,
  writeTask,
} from "./s2-helpers.js";
import { outcome } from "./test-env.js";

function taskWtPath(goal: E2EGoal, slug: string): string {
  const paths = resolveGoalPaths(
    loadConfigs(goal.repo.dir),
    goal.repo.dir,
    "demo",
  );
  return path.join(paths.worktreeRoot, "demo-tasks", slug);
}

describe("reclaim at the terminal fact", () => {
  it.skipIf(process.platform === "win32")(
    "removes merged, finished and cancelled trees and keeps parked ones",
    async () => {
      const { repo, goal } = setupFlowRepo({ goal: "reclaim-demo" });
      const root = makeTmp("factory-reclaim-root-");
      try {
        const runtime = await makeRuntime(repo, goal, {});
        const place = (slug: string): string => {
          const wt = path.join(root, slug);
          repo.createWorktree(`factory-task/${goal}/${slug}`, wt);
          return wt;
        };
        const merged = place("merged");
        await writeTask(runtime, task("merged"));
        await terminalRecord(runtime, "merged", "merge");
        const gateScratch = path.join(merged, ".cache", "gate");
        fs.mkdirSync(gateScratch, { recursive: true });
        fs.writeFileSync(path.join(gateScratch, "blob"), "x", "utf8");

        const finished = place("finished");
        await writeTask(
          runtime,
          task("finished", { kind: "spike", flow: "spike" }),
        );
        await terminalRecord(runtime, "finished", "finish");

        const cancelled = place("cancelled");
        await writeTask(runtime, task("cancelled"));
        await terminalRecord(runtime, "cancelled", "cancel");

        // A parked tree is the tree a pending kept-land or steward resolve
        // still needs; reclaim must leave it standing.
        const parked = place("parked");
        await writeTask(runtime, task("parked"));
        await terminalRecord(runtime, "parked", "park");

        // Delivered launch baselines retire with their task owner.
        const { recordsDir } = runtime.paths;
        const baselineSlugs = () =>
          fs.readdirSync(path.join(recordsDir, "launch-baselines", "tasks"));
        for (const slug of ["merged", "finished", "cancelled", "parked"]) {
          new LaunchBaseline({
            recordsDir,
            identity: {
              kind: "task",
              goal,
              slug,
              step: "implement",
            },
            key: "implement",
            folderPath: recordsDir,
            step: "implement",
            vars: { task_path: runtime.store.tasks.path(slug) },
          }).onDelivered();
        }
        expect(await reclaimTaskTree(runtime, "merged")).toEqual([merged]);
        expect(fs.existsSync(merged)).toBe(false);
        expect(fs.existsSync(gateScratch)).toBe(false);
        expect(await reclaimTaskTree(runtime, "finished")).toEqual([finished]);
        expect(fs.existsSync(finished)).toBe(false);
        expect(await reclaimTaskTree(runtime, "cancelled")).toEqual([
          cancelled,
        ]);
        expect(fs.existsSync(cancelled)).toBe(false);
        expect(await reclaimTaskTree(runtime, "parked")).toEqual([]);
        expect(fs.existsSync(parked)).toBe(true);
        expect(baselineSlugs()).toEqual(["parked"]);
        // The launch and goal-end sweep retires what no terminal fact reached.
        new LaunchBaseline({
          recordsDir,
          identity: { kind: "task", goal, slug: "merged", step: "review" },
          key: "review",
          folderPath: recordsDir,
          step: "review",
          vars: { task_path: runtime.store.tasks.path("merged") },
        }).onDelivered();
        const open = await runtime.store.startRecord({
          iteration: 1,
          slug: "merged",
          step: "review",
          round: 1,
          actor: "agent",
        });
        await sweepWorktrees(runtime);
        expect(baselineSlugs().sort()).toEqual(["merged", "parked"]);
        await open.finish({ ok: true });
        await sweepWorktrees(runtime);
        expect(baselineSlugs()).toEqual(["parked"]);
        expect(
          repo.git([
            "rev-parse",
            "--verify",
            "--quiet",
            `refs/heads/factory-task/${goal}/parked`,
          ]).code,
        ).toBe(0);
      } finally {
        cleanupFlowRepo(repo);
        fs.rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "keeps the tree while a turn of the task is open",
    async () => {
      const { repo, goal } = setupFlowRepo({ goal: "reclaim-demo" });
      const root = makeTmp("factory-reclaim-root-");
      try {
        const runtime = await makeRuntime(repo, goal, {});
        const wt = path.join(root, "merged");
        repo.createWorktree(`factory-task/${goal}/merged`, wt);
        await writeTask(runtime, task("merged"));
        await terminalRecord(runtime, "merged", "merge");
        const open = await runtime.store.startRecord({
          iteration: 1,
          slug: "merged",
          step: "implement",
          round: 1,
          actor: "agent",
        });
        expect(await reclaimTaskTree(runtime, "merged")).toEqual([]);
        expect(fs.existsSync(wt)).toBe(true);
        await open.finish({ ok: true });
        expect(await reclaimTaskTree(runtime, "merged")).toEqual([wt]);
        expect(fs.existsSync(wt)).toBe(false);
      } finally {
        cleanupFlowRepo(repo);
        fs.rmSync(root, { recursive: true, force: true });
      }
    },
  );

  const posixOnly = process.platform !== "win32" ? it : it.skip;
  posixOnly(
    "reports a failed removal once, retries it, and never throws",
    async () => {
      const { repo, goal } = setupFlowRepo({ goal: "reclaim-demo" });
      const warnings: string[] = [];
      const warn = spyOn(console, "warn").mockImplementation(
        (...args: unknown[]) => {
          warnings.push(args.map(String).join(" "));
        },
      );
      let root = "";
      try {
        const runtime = await makeRuntime(repo, goal, {});
        const wt = taskWorktreesRoot(runtime, "merged");
        repo.createWorktree(`factory-task/${goal}/merged`, wt);
        await writeTask(runtime, task("merged"));
        await terminalRecord(runtime, "merged", "merge");
        const other = taskWorktreesRoot(runtime, "cancelled");
        repo.createWorktree(`factory-task/${goal}/cancelled`, other);
        await writeTask(runtime, task("cancelled"));
        await terminalRecord(runtime, "cancelled", "cancel");
        root = path.dirname(wt);

        // A read-only parent makes both the git removal and the rm fallback
        // fail the way a locked tree does on Windows.
        fs.chmodSync(root, 0o555);
        expect(await reclaimTaskTree(runtime, "merged")).toEqual([]);
        expect(fs.existsSync(wt)).toBe(true);
        const reported = () =>
          warnings.filter((line) => line.includes("merged")).length;
        expect(reported()).toBe(1);

        // A retry while the parent is still read-only fails again, and the
        // failure is deduplicated: it is not reported a second time.
        expect(await reclaimTaskTree(runtime, "cancelled")).toEqual([]);
        expect(fs.existsSync(wt)).toBe(true);
        expect(reported()).toBe(1);

        // Once the parent is writable the retry removes both trees, still
        // with a single report.
        fs.chmodSync(root, 0o755);
        expect(await reclaimTaskTree(runtime, "cancelled")).toEqual([
          wt,
          other,
        ]);
        expect(fs.existsSync(wt)).toBe(false);
        expect(fs.existsSync(other)).toBe(false);
        expect(reported()).toBe(1);
      } finally {
        warn.mockRestore();
        if (root && fs.existsSync(root)) fs.chmodSync(root, 0o755);
        cleanupFlowRepo(repo);
        if (root && fs.existsSync(root)) {
          fs.rmSync(root, { recursive: true, force: true });
        }
      }
    },
  );

  it("cancels a routed task and reclaims its tree", async () => {
    const { repo, goal } = setupFlowRepo({ goal: "reclaim-demo" });
    const root = makeTmp("factory-reclaim-root-");
    try {
      const runtime = await makeRuntime(repo, goal, {});
      const wt = path.join(root, "route-cancelled");
      repo.createWorktree(`factory-task/${goal}/route-cancelled`, wt);
      await writeTask(runtime, task("route-cancelled"));
      await cancelRoutes(runtime, 1, await deriveState(runtime), [
        { slug: "route-cancelled", cause: "no longer needed" },
      ]);
      expect(fs.existsSync(wt)).toBe(false);
      expect(
        (await deriveState(runtime)).tasks["route-cancelled"]!.status,
      ).toBe("cancelled");
    } finally {
      cleanupFlowRepo(repo);
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("cancels a plan-named task and reclaims its tree", async () => {
    const { repo, goal } = setupFlowRepo({ goal: "reclaim-demo" });
    const root = makeTmp("factory-reclaim-root-");
    try {
      const runtime = await makeRuntime(repo, goal, {});
      const wt = path.join(root, "plan-cancelled");
      repo.createWorktree(`factory-task/${goal}/plan-cancelled`, wt);
      await writeTask(runtime, task("plan-cancelled"));
      await cancelPlanNamed(
        runtime,
        await deriveState(runtime),
        [
          {
            plan: goalPlan(runtime.paths.goalDir),
            text: "cancelled: plan-cancelled — superseded\n",
            exists: true,
          },
        ],
        1,
      );
      expect(fs.existsSync(wt)).toBe(false);
      expect((await deriveState(runtime)).tasks["plan-cancelled"]!.status).toBe(
        "cancelled",
      );
    } finally {
      cleanupFlowRepo(repo);
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("per-launch kernel scratch root", () => {
  it("prunes stale roots of the same goal and removes its own at launch end", () => {
    const worktreeRoot = makeTmp("factory-scratch-");
    try {
      const stale = path.join(
        worktreeRoot,
        ".factory-runtime",
        "scratch",
        "demo",
        "stale-launch",
      );
      fs.mkdirSync(stale, { recursive: true });
      fs.writeFileSync(path.join(stale, "junk"), "x", "utf8");
      const otherGoal = path.join(
        worktreeRoot,
        ".factory-runtime",
        "scratch",
        "other",
        "live-launch",
      );
      fs.mkdirSync(otherGoal, { recursive: true });

      const root = createLaunchScratchRoot(worktreeRoot, "demo", "launch-1");
      expect(fs.existsSync(stale)).toBe(false);
      expect(fs.existsSync(otherGoal)).toBe(true);
      expect(launchScratchRoot()).toBe(root);
      const dir = makeLaunchScratchDir("factory-junit-");
      expect(path.dirname(dir)).toBe(root);
      expect(fs.existsSync(path.join(dir, SCRATCH_OWNER_FILE))).toBe(true);
      fs.writeFileSync(path.join(dir, "report.xml"), "<x/>", "utf8");

      removeLaunchScratchRoot(root);
      expect(fs.existsSync(root)).toBe(false);
      expect(launchScratchRoot()).toBe(os.tmpdir());
    } finally {
      removeLaunchScratchRoot(
        path.join(
          worktreeRoot,
          ".factory-runtime",
          "scratch",
          "demo",
          "launch-1",
        ),
      );
      fs.rmSync(worktreeRoot, { recursive: true, force: true });
    }
  });
});

describe("mid-run reclaim in a multi-iteration launch", () => {
  it("removes a merged tree before the next boundary and keeps the parked one", async () => {
    const goal = makeGoal();
    const observed: {
      alpha?: boolean;
      beta?: boolean;
      alphaSecond?: boolean;
      scratch?: number;
    } = {};
    try {
      writePlan(
        goal.goalDir,
        "# Milestone 1\n\n## alpha\nCreate alpha.txt.\nDone when: alpha.txt exists.\n\n" +
          "## beta\nCreate beta.txt.\nDone when: beta.txt exists.\n",
      );
      writeGoalTask(
        goal.goalDir,
        simpleTask("alpha", "alpha.txt", { flow: "just-implement" }),
      );
      writeGoalTask(
        goal.goalDir,
        simpleTask("beta", "beta.txt", { flow: "just-implement" }),
      );
      const alphaWt = taskWtPath(goal, "alpha");
      const betaWt = taskWtPath(goal, "beta");
      const scratchGoalDir = path.join(
        resolveGoalPaths(loadConfigs(goal.repo.dir), goal.repo.dir, "demo")
          .worktreeRoot,
        ".factory-runtime",
        "scratch",
        "demo",
      );
      const harness = new FakeHarness({ id: "fake" });
      harness.script(
        (req, ctx) => {
          observed.alpha = fs.existsSync(alphaWt);
          observed.beta = fs.existsSync(betaWt);
          observed.scratch = fs.existsSync(scratchGoalDir)
            ? fs.readdirSync(scratchGoalDir).length
            : 0;
          observed.alphaSecond = fs.existsSync(alphaWt);
          ctx.writeOutcome(
            outcome({ summary: "architect done", decision: "done" }),
          );
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "architect" }), fallback: true },
      );
      harness.script(
        (req, ctx) => {
          ctx.writeOutcome(
            outcome({
              summary: "plan check ok",
              planCheck: { verdict: "progress", evidence: [], followUps: [] },
            }),
          );
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: PLAN_CHECK_STEP }), fallback: true },
      );
      harness.script(
        (req, ctx) => {
          fs.writeFileSync(
            path.join(req.cwd!, "alpha.txt"),
            "alpha.txt\n",
            "utf8",
          );
          ctx.writeOutcome(
            outcome({
              ending: { ending: "integrate" },
              summary: "alpha done",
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
            outcome({ status: "blocked", summary: "beta needs an input" }),
          );
          return fakeTurnResult(req);
        },
        { when: whenTurn({ slug: "beta", step: "implement" }) },
      );
      harness.script(
        (req, ctx) => {
          ctx.writeOutcome(
            outcome({
              summary: "left beta parked",
              stallRoutes: [
                { slug: "beta", action: "leave", reason: "left for later" },
              ],
            }),
          );
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "pm" }), fallback: true },
      );
      const result = await runGoal({
        repo: goal.repo.dir,
        goal: "demo",
        iterations: 2,
        harnesses: { fake: withKernelRoleFallbacks(harness) },
        baseGates: false,
        priceSource: testPriceSource(goal.repo.dir),
      });
      expect(result.stop).toBe("done");
      expect(result.state.tasks.alpha!.status).toBe("merged");
      expect(result.state.tasks.beta!.status).toBe("parked");
      // Observed mid-launch: at the first boundary alpha's tree is already
      // gone and this launch's scratch root stands; at the second boundary
      // beta's parked tree is still kept mid-run.
      expect(observed.alpha).toBe(false);
      expect(observed.beta).toBe(true);
      expect(observed.alphaSecond).toBe(false);
      expect(observed.scratch).toBe(1);
      expect(fs.existsSync(alphaWt)).toBe(false);
      expect(fs.existsSync(betaWt)).toBe(true);
      // No kernel temp dir outlives the launch.
      expect(
        !fs.existsSync(scratchGoalDir) ||
          fs.readdirSync(scratchGoalDir).length === 0,
      ).toBe(true);
    } finally {
      cleanup(goal);
    }
  });
});
