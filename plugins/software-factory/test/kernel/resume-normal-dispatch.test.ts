import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { statusGoal } from "../../src/cli/commands.js";
import { getRunLockPath } from "../../src/cli/lock.js";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import {
  loadConfigs,
  resolveGoalPaths,
  resolveLaunchTarget,
} from "../../src/kernel/config.js";
import { derive } from "../../src/kernel/derive.js";
import { runDispatch } from "../../src/kernel/dispatch.js";
import { DECIDE_STEP } from "../../src/kernel/pending-signal.js";
import { recoverLaunch } from "../../src/kernel/recovery.js";
import { createFolderStore } from "../../src/kernel/store.js";
import { noBound } from "../helpers/consult-bound.js";
import { testPriceSource } from "../helpers/price-source.js";
import { createTmpRepo } from "../helpers/tmp-repo.js";
import { decide } from "./derive-builders.js";
import { rec, recordStart, script, task } from "./helpers.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  setupFlowRepo,
  writeTask,
} from "./s2-helpers.js";
import { outcome } from "./test-env.js";

const BARE_CRASH = { kind: "infra", cause: "crash" } as const;

describe("resume is normal dispatch", () => {
  it("counts recovery-sealed crashes like reported ones toward the infra signal", () => {
    const agent = derive(
      [task("a")],
      [
        rec(1, { ok: false, stop: BARE_CRASH, outcome: undefined }),
        rec(2, { ok: false, stop: BARE_CRASH, outcome: undefined }),
      ],
    );
    expect(agent.tasks.a!.turns).toBe(2);
    expect(agent.tasks.a!.pendingSignal).toEqual({
      kind: "infra",
      evidence: "implement reported crash twice",
    });

    const scripted = derive(
      [task("a")],
      [
        script(1, { step: "implement", ok: false, stop: BARE_CRASH }),
        script(2, { step: "implement", ok: false, stop: BARE_CRASH }),
      ],
    );
    expect(scripted.tasks.a!.turns).toBe(2);
    expect(scripted.tasks.a!.pendingSignal?.kind).toBe("infra");

    // A scripted mirror of an agent attempt is the same attempt, not a new
    // one: it must not double-count toward the infra signal.
    const mirrored = derive(
      [task("a")],
      [
        rec(1, { ok: false, stop: BARE_CRASH, outcome: undefined }),
        script(2, { step: "implement", ok: false, stop: BARE_CRASH }),
        rec(3, { ok: false, stop: BARE_CRASH, outcome: undefined }),
      ],
    );
    expect(mirrored.tasks.a!.turns).toBe(2);
    expect(mirrored.tasks.a!.pendingSignal?.kind).toBe("infra");

    const checked = derive(
      [task("a")],
      [
        rec(1, {
          step: "implement",
          ok: true,
          outcome: outcome({ summary: "done", changeSummary: "done" }),
        }),
        script(2, { step: "checks", ok: false, stop: BARE_CRASH }),
        script(3, { step: "checks", ok: false, stop: BARE_CRASH }),
      ],
    );
    expect(checked.tasks.a!.turns).toBe(3);
    expect(checked.tasks.a!.pendingSignal).toEqual({
      kind: "infra",
      evidence: "checks reported crash twice",
    });

    // A step that dies every attempt stops at normal accounting, never a
    // resume gate: decide parks on the infra signal instead.
    const decide = derive(
      [task("a")],
      [
        rec(1, {
          step: DECIDE_STEP,
          ok: false,
          stop: BARE_CRASH,
          outcome: undefined,
        }),
        rec(2, {
          step: DECIDE_STEP,
          ok: false,
          stop: BARE_CRASH,
          outcome: undefined,
        }),
      ],
    );
    expect(decide.tasks.a!.phase).toBe("parked");
    expect(decide.tasks.a!.park?.kind).toBe("infra");
  });

  it("approving a repeated checks crash resumes the gate and a green run advances", () => {
    const agent = derive(
      [task("a")],
      [
        rec(1, {
          step: "implement",
          ok: true,
          outcome: outcome({ summary: "done", changeSummary: "done" }),
        }),
        script(2, { step: "checks", ok: false, stop: BARE_CRASH }),
        script(3, { step: "checks", ok: false, stop: BARE_CRASH }),
        decide(4, "approve"),
        script(5, { step: "checks", ok: true, tree: "tree-1" }),
      ],
    );
    expect(agent.tasks.a!.pendingSignal).toBeUndefined();
    expect(agent.tasks.a!.phase).toBe("qa");
  });

  it("recovery closes every unended record under the goal lock", async () => {
    const { repo, goal } = setupFlowRepo();
    try {
      const runtime = await makeRuntime(repo, goal, {
        fake: new FakeHarness({ id: "fake" }),
      });
      await runtime.store.startRecord(
        recordStart({ slug: "task", step: "implement" }),
      );
      await runtime.store.startRecord(
        recordStart({ slug: undefined, step: "architect" }),
      );
      const done = await runtime.store.startRecord(
        recordStart({ slug: "task", step: "review" }),
      );
      await done.finish({
        ok: true,
        outcome: outcome({ summary: "old", verdict: "approve" }),
      });

      expect(await recoverLaunch(runtime)).toBe(2);

      const records = await runtime.store.listRecords();
      const closed = records.filter((r) => r.orphan !== undefined);
      expect(closed).toHaveLength(2);
      for (const record of closed) {
        expect(record.endedAt).toBeDefined();
        expect(record.stop).toEqual(BARE_CRASH);
        expect(record.orphan?.closedBy).toBe("recovery");
      }
      const review = records.find((r) => r.step === "review");
      expect(review?.ok).toBe(true);
      expect(review?.outcome?.summary).toBe("old");
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);

  it("dispatch closes an unended orphan it does not own and dispatches the task", async () => {
    const { repo, goal } = setupFlowRepo();
    try {
      const harness = new FakeHarness({ id: "fake" });
      harness.script((req, ctx) => {
        fs.writeFileSync(path.join(req.cwd!, "sim.txt"), "ok\n", "utf8");
        ctx.writeOutcome(
          outcome({ summary: "done", changeSummary: "add sim.txt" }),
        );
        return fakeTurnResult(req);
      });
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      await writeTask(runtime, task("sim-dummy", { flow: "just-implement" }));
      await runtime.store.startRecord(
        recordStart({
          iteration: 1,
          slug: "sim-dummy",
          step: "implement",
          startedAt: new Date(Date.now() - 2_000).toISOString(),
          owner: { launchId: "dead-launch", pid: 424242, host: "dead-host" },
        }),
      );

      const res = await runDispatch(runtime, { ...noBound, iteration: 1 });
      expect(res.reason).toBe("boundary");

      const records = await runtime.store.listRecords();
      const closedOrphan = records.find(
        (r) => r.slug === "sim-dummy" && r.orphan !== undefined,
      );
      expect(closedOrphan?.orphan?.closedBy).toBe("dispatch");
      expect(closedOrphan?.endedAt).toBeDefined();
      expect(
        records.some(
          (r) => r.slug === "sim-dummy" && r.step === "merge" && r.ok === true,
        ),
      ).toBe(true);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);

  it("status reads unended records as running only under a held goal lock", async () => {
    const repo = createTmpRepo();
    try {
      repo.writeFile(
        ".factory/repo.yaml",
        "baseBranch: main\nartifactRoot: .factory/artifacts\n",
      );
      const goalDir = path.join(repo.dir, ".factory/artifacts/demo");
      const store = createFolderStore(goalDir, undefined, {});
      await store.ensureLayout();
      await store.writeTask(task("dead-task"));
      await store.writeTask(task("live-task"));
      await store.startRecord(recordStart({ slug: "dead-task" }));
      await store.startRecord(recordStart({ slug: "live-task" }));

      const priceSource = testPriceSource(repo.dir);
      const free = await statusGoal(repo.dir, "demo", {
        json: true,
        priceSource,
      });
      expect(free.state.tasks["live-task"]?.status).toBe("ready");
      expect(free.state.tasks["dead-task"]?.status).toBe("ready");

      const target = resolveLaunchTarget(repo.dir);
      const paths = resolveGoalPaths(loadConfigs(target), target, "demo");
      const lockPath = getRunLockPath(repo.dir, "goal-demo", {
        runtimeDir: path.join(paths.worktreeRoot, ".factory-runtime"),
      });
      fs.mkdirSync(path.dirname(lockPath), { recursive: true });
      fs.writeFileSync(
        lockPath,
        JSON.stringify({
          pid: process.pid,
          host: os.hostname(),
          start: new Date().toISOString(),
        }),
        "utf8",
      );
      try {
        const held = await statusGoal(repo.dir, "demo", {
          json: true,
          priceSource,
        });
        expect(held.state.tasks["live-task"]?.status).toBe("running");
        expect(held.state.tasks["dead-task"]?.status).toBe("running");
        const parsed = JSON.parse(held.statusJson!) as {
          tasks: { open: { slug: string; status: string }[] };
        };
        expect(
          parsed.tasks.open.find((t) => t.slug === "live-task")?.status,
        ).toBe("running");
        expect(
          parsed.tasks.open.find((t) => t.slug === "dead-task")?.status,
        ).toBe("running");
      } finally {
        fs.rmSync(lockPath, { force: true });
      }
    } finally {
      repo.cleanup();
    }
  }, 60_000);
});
