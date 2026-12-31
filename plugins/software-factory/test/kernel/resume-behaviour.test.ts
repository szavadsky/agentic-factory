import { describe, expect, it } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getRunLockPath } from "../../src/kernel/lock.js";
import { hostOs } from "../../src/core/os/index.js";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import type { SessionRef } from "../../src/harness/types.js";
import {
  loadConfigs,
  resolveGoalPaths,
  resolveLaunchTarget,
} from "../../src/kernel/config.js";
import { derive } from "../../src/kernel/derive.js";
import { createDrainController } from "../../src/kernel/signals.js";
import { ensureTaskWorktree } from "../../src/kernel/worktree.js";
import { expectDispatch } from "./e2e-helpers.js";
import {
  ALPHA,
  BETA,
  goalStore,
  PLAN,
  scriptInterruptedFirstLaunch,
  setupRepo,
  silenceWarn,
  turnsBeforeFirstTask,
} from "./resume-helpers.js";
import { makeRuntime, whenTurn } from "./s2-helpers.js";
import { outcome } from "./test-env.js";

type Repo = ReturnType<typeof setupRepo>["repo"];

interface InterruptedTurn {
  /** The worktree the dying turn was working in. */
  wtPath: string;
  session: SessionRef;
}

describe("resume is normal dispatch — relaunch", () => {
  it.skipIf(process.platform === "win32")(
    "reaps the dead launch, commits its tree and relaunches the same turn with work kept",
    async () => {
      const { repo, goalDir, taskDir } = setupRepo();
      const controller = createDrainController();
      const restoreWarn = silenceWarn();
      try {
        const interrupted = await interruptedBetaTurn(
          repo,
          goalDir,
          taskDir,
          controller,
        );
        const intentBefore = fs.readFileSync(
          path.join(goalDir, "intent.md"),
          "utf8",
        );
        const classBefore = fs.readFileSync(
          path.join(goalDir, "class.yaml"),
          "utf8",
        );
        const planted =
          process.platform === "win32"
            ? undefined
            : plantDeadLaunchLedger(repo);
        try {
          const records = await relaunchInterruptedTurn(
            repo,
            goalDir,
            interrupted,
          );
          const state = derive(await goalStore(goalDir).listTasks(), records);
          expect(state.goal).toBe("done");
          expect(state.tasks.beta!.status).toBe("merged");
          // A resume rewrites no authored file.
          expect(fs.readFileSync(path.join(goalDir, "intent.md"), "utf8")).toBe(
            intentBefore,
          );
          expect(
            fs.readFileSync(path.join(goalDir, "class.yaml"), "utf8"),
          ).toBe(classBefore);
          const sealed = records.find(
            (r) =>
              r.slug === "beta" &&
              r.step === "implement" &&
              r.stop?.kind === "infra",
          );
          expect(sealed?.ok).toBe(false);
          expect(sealed?.session).toEqual(interrupted.session);
          // The resumed turn ran in the interrupted iteration, not a new one.
          expect(
            records
              .filter((r) => r.slug === "beta")
              .every((r) => r.iteration === 1),
          ).toBe(true);
          expect(
            repo.git(["show", "factory/demo:beta.txt"]).stdout.trim(),
          ).toBe("beta");
          if (planted) {
            const osDriver = hostOs();
            for (
              let i = 0;
              i < 100 && osDriver.isProcessAlive(planted.pgid);
              i++
            ) {
              await Bun.sleep(20);
            }
            expect(osDriver.isProcessAlive(planted.pgid)).toBe(false);
            expect(fs.existsSync(planted.ledgerPath)).toBe(false);
          }
        } finally {
          planted?.cleanup();
        }
      } finally {
        restoreWarn();
        repo.cleanup();
      }
    },
  );

  it("an interrupt inside the boundary resumes the iteration and dispatches its tasks", async () => {
    const { repo, goalDir, taskDir } = setupRepo();
    const controller = createDrainController();
    const restoreWarn = silenceWarn();
    try {
      await interruptBoundary(goalDir, taskDir, controller, repo);
      const store = goalStore(goalDir);
      const interrupted = derive(
        await store.listTasks(),
        await store.listRecords(),
      );
      expect(interrupted.interrupted).toBe(true);
      expect(interrupted.iteration).toBe(1);
      expect(interrupted.tasks.alpha!.status).toBe("ready");
      expect(interrupted.tasks.beta!.status).toBe("ready");
      expect(
        (await store.listRecords()).some((r) => r.slug !== undefined),
      ).toBe(false);

      const second = await dispatchAfterBoundary(repo);
      const records = await store.listRecords();
      const state = derive(await store.listTasks(), records);
      expect(state.goal).toBe("done");
      expect(state.tasks.alpha!.status).toBe("merged");
      expect(state.tasks.beta!.status).toBe("merged");
      // The resumed pass did not rerun the boundary: one architect, no refusal.
      expect(
        records.filter(
          (r) =>
            r.actor === "agent" && r.step === "architect" && r.iteration === 1,
        ),
      ).toHaveLength(1);
      expect(records.some((r) => r.step === "resume-refused")).toBe(false);
      expect(
        records
          .filter((r) => r.slug !== undefined)
          .every((r) => r.iteration === 1),
      ).toBe(true);
      expect(turnsBeforeFirstTask(second)).toEqual([]);
    } finally {
      restoreWarn();
      repo.cleanup();
    }
  });
});

/** Runs the first launch to a clean SIGINT during alpha's review, then leaves beta's implement turn open. */
async function interruptedBetaTurn(
  repo: Repo,
  goalDir: string,
  taskDir: string,
  controller: ReturnType<typeof createDrainController>,
): Promise<InterruptedTurn> {
  const first = new FakeHarness({ id: "fake" });
  scriptInterruptedFirstLaunch(first, goalDir, taskDir, controller);
  await expectDispatch(130, ["run", "--repo", repo.dir, "--goal", "demo"], {
    harnesses: { fake: first },
    signals: controller,
  });

  const runtime = await makeRuntime(repo, "demo", {
    fake: new FakeHarness({ id: "fake" }),
  });
  const beta = (await runtime.store.listTasks()).find(
    (candidate) => candidate.slug === "beta",
  );
  if (!beta) throw new Error("the first launch filed no beta task");
  const ensured = await ensureTaskWorktree(runtime, beta);
  if (ensured.error) throw new Error(ensured.error);
  fs.writeFileSync(path.join(ensured.path, "beta.txt"), "half\n", "utf8");
  const session: SessionRef = {
    harness: "fake",
    id: "session-beta-1",
    cwd: ensured.path,
    model: { id: "fake-impl" },
    lastRequestStartedAt: new Date().toISOString(),
    retentionTier: "short",
    compacted: false,
  };
  await runtime.store.startRecord({
    iteration: 1,
    slug: "beta",
    step: "implement",
    round: 1,
    actor: "agent",
    alias: "implementer",
    model: { id: "fake-impl" },
    session,
  });
  const orphans = (await runtime.store.listRecords()).filter((r) => !r.endedAt);
  expect(orphans).toHaveLength(1);
  return { wtPath: ensured.path, session };
}

/**
 * Plants the residue a SIGKILLed launch leaves: a stale goal lock held by a
 * dead pid and a launch-ledger entry naming a live detached process group.
 * The next launch's lock takeover must reap the group via the ledger.
 */
function plantDeadLaunchLedger(repo: Repo): {
  pgid: number;
  ledgerPath: string;
  cleanup: () => void;
} {
  const child = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
  child.unref();
  const pgid = child.pid!;
  const deadPid = spawnSync(process.execPath, ["-e", ""]).pid ?? -1;
  const target = resolveLaunchTarget(repo.dir);
  const paths = resolveGoalPaths(loadConfigs(target), target, "demo");
  const lockPath = getRunLockPath(target.root, "goal-demo", {
    runtimeDir: path.join(paths.worktreeRoot, ".factory-runtime"),
  });
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  fs.writeFileSync(
    lockPath,
    JSON.stringify({
      pid: deadPid,
      host: os.hostname(),
      start: new Date(Date.now() - 60_000).toISOString(),
    }),
    "utf8",
  );
  const startTime = hostOs().processStartTime(pgid);
  const ledgerPath = `${lockPath}.ledger`;
  fs.writeFileSync(
    ledgerPath,
    `${JSON.stringify({
      pgid,
      ...(startTime === undefined ? {} : { startTime }),
    })}\n`,
    "utf8",
  );
  return {
    pgid,
    ledgerPath,
    cleanup: () => {
      try {
        process.kill(-pgid, "SIGKILL");
      } catch {
        // Already reaped.
      }
    },
  };
}

/**
 * Relaunches the goal. The beta implement turn asserts the relaunch itself:
 * the committed tree with the half-written file in the same worktree and the
 * recorded session.
 */
async function relaunchInterruptedTurn(
  repo: Repo,
  goalDir: string,
  interrupted: InterruptedTurn,
) {
  const second = new FakeHarness({ id: "fake" });
  second.script(
    (req, ctx) => {
      expect(req.cwd).toBe(interrupted.wtPath);
      expect(fs.readFileSync(path.join(req.cwd!, "beta.txt"), "utf8")).toBe(
        "half\n",
      );
      expect(req.session).toEqual(interrupted.session);
      expect(
        repo.git(["status", "--porcelain"], { cwd: req.cwd! }).stdout,
      ).toBe("");
      expect(
        repo.git(["show", "HEAD:beta.txt"], { cwd: req.cwd! }).stdout.trim(),
      ).toBe("half");
      fs.writeFileSync(path.join(req.cwd!, "beta.txt"), "beta\n", "utf8");
      ctx.writeOutcome(
        outcome({
          ending: { ending: "integrate" },
          summary: "beta finished",
          changeSummary: "add beta.txt",
        }),
      );
      return fakeTurnResult(req);
    },
    { when: whenTurn({ slug: "beta", step: "implement" }) },
  );
  second.script(
    (req, ctx) => {
      ctx.writeOutcome(
        outcome({
          ending: { ending: "integrate" },
          summary: "beta approved",
          verdict: "approve",
          changeSummary: "add beta.txt",
        }),
      );
      return fakeTurnResult(req);
    },
    { when: whenTurn({ slug: "beta", step: "review" }) },
  );
  second.script(
    (req, ctx) => {
      ctx.writeOutcome(outcome({ summary: "goal met", decision: "done" }));
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: "architect" }) },
  );
  await expectDispatch(
    0,
    ["run", "--repo", repo.dir, "--goal", "demo", "--iterations", "3"],
    { harnesses: { fake: second } },
  );
  return await goalStore(goalDir).listRecords();
}

/** Runs the first launch to a SIGINT on the boundary turn that files the tasks. */
async function interruptBoundary(
  goalDir: string,
  taskDir: string,
  controller: ReturnType<typeof createDrainController>,
  repo: Repo,
): Promise<void> {
  const first = new FakeHarness({ id: "fake" });
  first.script((req, ctx) => {
    fs.writeFileSync(path.join(goalDir, "plan.md"), PLAN, "utf8");
    ctx.writeOutcome(outcome({ summary: "planned", decision: "continue" }));
    return fakeTurnResult(req);
  });
  first.script((req, ctx) => {
    fs.writeFileSync(path.join(taskDir, "alpha.md"), ALPHA, "utf8");
    fs.writeFileSync(path.join(taskDir, "beta.md"), BETA, "utf8");
    controller.handleSignal("SIGINT");
    ctx.writeOutcome(outcome({ summary: "filed" }));
    return fakeTurnResult(req);
  });
  await expectDispatch(130, ["run", "--repo", repo.dir, "--goal", "demo"], {
    harnesses: { fake: first },
    signals: controller,
  });
}

/** The resumed dispatch runs both ready tasks and the closing boundary. */
async function dispatchAfterBoundary(repo: Repo): Promise<FakeHarness> {
  const second = new FakeHarness({ id: "fake" });
  for (const [slug, file] of [
    ["alpha", "alpha.txt"],
    ["beta", "beta.txt"],
  ] as const) {
    second.script(
      (req, ctx) => {
        fs.writeFileSync(path.join(req.cwd!, file), `${slug}\n`, "utf8");
        ctx.writeOutcome(
          outcome({
            ending: { ending: "integrate" },
            summary: `${slug} added`,
            changeSummary: `add ${file}`,
          }),
        );
        return fakeTurnResult(req);
      },
      { when: whenTurn({ slug, step: "implement" }) },
    );
    second.script(
      (req, ctx) => {
        ctx.writeOutcome(
          outcome({
            ending: { ending: "integrate" },
            summary: `${slug} approved`,
            verdict: "approve",
            changeSummary: `add ${file}`,
          }),
        );
        return fakeTurnResult(req);
      },
      { when: whenTurn({ slug, step: "review" }) },
    );
  }
  second.script(
    (req, ctx) => {
      ctx.writeOutcome(outcome({ summary: "goal met", decision: "done" }));
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: "architect" }) },
  );
  await expectDispatch(
    0,
    ["run", "--repo", repo.dir, "--goal", "demo", "--iterations", "3"],
    { harnesses: { fake: second } },
  );
  return second;
}
