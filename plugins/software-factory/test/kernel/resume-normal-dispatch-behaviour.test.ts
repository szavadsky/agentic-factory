import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { nextCheckerRound } from "../../src/kernel/boundary-checker.js";
import { contextPackRelPath } from "../../src/kernel/context-pack.js";
import { derive } from "../../src/kernel/derive.js";
import { postSteer } from "../../src/kernel/mailbox.js";
import { PLAN_CHECK_STEP } from "../../src/kernel/plan-check.js";
import {
  hasUnreadableArtifact,
  planCheckSummonsArchitect,
} from "../../src/kernel/resume.js";
import { expectDispatch } from "./e2e-helpers.js";
import { script, task } from "./helpers.js";
import { drainedAfterAlpha, goalStore } from "./resume-helpers.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  setupFlowRepo,
  whenTurn,
  writeTask,
} from "./s2-helpers.js";
import { outcome } from "./test-env.js";

describe("hasUnreadableArtifact", () => {
  it("reports a task or hold quarantine record from the resumed iteration", () => {
    expect(
      hasUnreadableArtifact(
        [script(1, { iteration: 1, step: "task-quarantine" })],
        1,
      ),
    ).toBe(true);
    expect(
      hasUnreadableArtifact(
        [script(1, { iteration: 1, step: "hold-quarantine" })],
        1,
      ),
    ).toBe(true);
  });

  it("ignores another iteration's quarantine and non-quarantine records", () => {
    const records = [
      script(1, { iteration: 2, step: "task-quarantine" }),
      script(2, { iteration: 2, step: "hold-quarantine" }),
      script(3, { iteration: 1, step: "resume" }),
    ];
    expect(hasUnreadableArtifact(records, 1)).toBe(false);
  });
});

describe("planCheckSummonsArchitect", () => {
  const check = (
    id: number,
    iteration: number,
    verdict?: "architect" | "progress",
    actor: "agent" | "script" = "agent",
  ) =>
    script(id, {
      iteration,
      step: PLAN_CHECK_STEP,
      actor,
      outcome: outcome({
        summary: "plan check",
        planCheck: {
          verdict,
          evidence: [],
          followUps: [],
          concerns: [],
        },
      }),
    });

  it("treats a plan check with no verdict as the architect", () => {
    expect(planCheckSummonsArchitect([check(1, 1)], 1)).toBe(true);
    expect(
      planCheckSummonsArchitect(
        [script(1, { iteration: 1, step: PLAN_CHECK_STEP, actor: "agent" })],
        1,
      ),
    ).toBe(true);
    expect(planCheckSummonsArchitect([check(1, 1, "progress")], 1)).toBe(false);
  });

  it("reads the iteration's latest plan check", () => {
    expect(
      planCheckSummonsArchitect(
        [check(1, 1, "architect"), check(2, 1, "progress")],
        1,
      ),
    ).toBe(false);
    expect(
      planCheckSummonsArchitect(
        [check(1, 1, "progress"), check(2, 1, "architect")],
        1,
      ),
    ).toBe(true);
    expect(planCheckSummonsArchitect([check(1, 2, "architect")], 1)).toBe(
      false,
    );
    // Latest is by record seq, not array position.
    expect(
      planCheckSummonsArchitect(
        [check(2, 1, "progress"), check(1, 1, "architect")],
        1,
      ),
    ).toBe(false);
    expect(
      planCheckSummonsArchitect(
        [check(2, 1, "architect"), check(1, 1, "progress")],
        1,
      ),
    ).toBe(true);
  });

  it("ignores a script plan check", () => {
    expect(
      planCheckSummonsArchitect([check(1, 1, "architect", "script")], 1),
    ).toBe(false);
  });

  it("ignores recovery-sealed plancheck crashes but still summons on a genuine no-verdict turn", () => {
    const orphan = {
      reason: "record left unended by a dead launch",
      closedBy: "recovery" as const,
      checkedAt: "2026-12-18T13:01:41.327Z",
    };
    const sealedCrash = (id: number) =>
      script(id, {
        iteration: 1,
        step: PLAN_CHECK_STEP,
        actor: "agent",
        ok: false,
        stop: { kind: "infra", cause: "crash" },
        orphan,
      });
    const crashes = [sealedCrash(1), sealedCrash(2)];
    expect(planCheckSummonsArchitect(crashes, 1)).toBe(false);
    expect(
      planCheckSummonsArchitect([check(1, 1, "progress"), ...crashes], 1),
    ).toBe(false);
    const silent = script(3, {
      iteration: 1,
      step: PLAN_CHECK_STEP,
      actor: "agent",
    });
    expect(planCheckSummonsArchitect([...crashes, silent], 1)).toBe(true);
    const liveCrash = script(4, {
      iteration: 1,
      step: PLAN_CHECK_STEP,
      actor: "agent",
      ok: false,
      stop: { kind: "infra", cause: "crash" },
    });
    expect(planCheckSummonsArchitect([...crashes, liveCrash], 1)).toBe(true);
  });
});

describe("resume is normal dispatch — the relaunch runs the next step", () => {
  it("a plan check that summoned the architect runs the architect before any task turn", async () => {
    const { repo, goalDir } = await drainedAfterAlpha();
    try {
      const store = goalStore(goalDir);
      await store.appendRecord(
        { iteration: 1, step: "plancheck", round: 1, actor: "agent" },
        {
          ok: true,
          outcome: outcome({
            summary: "plan needs the architect",
            planCheck: {
              verdict: "architect",
              evidence: [],
              followUps: [],
              concerns: [],
            },
          }),
        },
      );
      const before = derive(await store.listTasks(), await store.listRecords());
      expect(before.interrupted).toBe(true);
      expect(before.iteration).toBe(1);

      const second = new FakeHarness({ id: "fake" });
      second.script(
        (req, ctx) => {
          fs.appendFileSync(
            path.join(goalDir, "plan.md"),
            "\n## architect ruling after the plan check\n",
            "utf8",
          );
          ctx.writeOutcome(
            outcome({
              summary: "the plan needs an architect",
              decision: "blocked",
            }),
          );
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "architect" }) },
      );
      await expectDispatch(
        2,
        ["run", "--repo", repo.dir, "--goal", "demo", "--iterations", "1"],
        { harnesses: { fake: second } },
      );

      const records = await store.listRecords();
      expect(
        records.filter(
          (r) =>
            r.actor === "agent" && r.step === "architect" && r.iteration === 1,
        ),
      ).toHaveLength(1);
      expect(
        records.filter(
          (r) =>
            r.actor === "agent" && r.step === "architect" && r.iteration === 2,
        ),
      ).toHaveLength(1);
      const pack = fs
        .readFileSync(path.join(goalDir, contextPackRelPath(2)), "utf8")
        .replaceAll("\\", "/");
      expect(pack).toContain("previous iteration summary:");
      expect(pack).toContain("iterations/1/summary.md");
      expect(records.filter((r) => r.slug === "beta")).toHaveLength(0);
      expect(records.some((r) => r.step === "resume-refused")).toBe(false);
    } finally {
      repo.cleanup();
    }
  });

  it("a resumed iteration whose ready work is held drains to the boundary", async () => {
    const { repo, goalDir } = await drainedAfterAlpha();
    try {
      const store = goalStore(goalDir);
      await postSteer(store, "s1", "Hold beta until the architect looks.");
      fs.mkdirSync(path.join(goalDir, "mailbox/holds"), { recursive: true });
      fs.writeFileSync(
        path.join(goalDir, "mailbox/holds/s1.yaml"),
        "slugs: [beta]\ngoal: false\n",
        "utf8",
      );

      const second = new FakeHarness({ id: "fake" });
      for (let i = 0; i < 4; i++) {
        second.script((req, ctx) => {
          ctx.writeOutcome(
            outcome({ summary: "still going", decision: "continue" }),
          );
          return fakeTurnResult(req);
        });
      }
      await expectDispatch(
        3,
        ["run", "--repo", repo.dir, "--goal", "demo", "--iterations", "1"],
        { harnesses: { fake: second } },
      );

      const records = await store.listRecords();
      expect(records.filter((r) => r.slug === "beta")).toHaveLength(0);
      expect(
        records.filter(
          (r) =>
            r.actor === "agent" && r.step === "architect" && r.iteration === 2,
        ),
      ).toHaveLength(1);
      expect(records.some((r) => r.step === "resume-refused")).toBe(false);
    } finally {
      repo.cleanup();
    }
  });

  it("a steer routed to the architect before the interrupt waits for the next boundary; ready work dispatches first", async () => {
    const { repo, goalDir } = await drainedAfterAlpha();
    try {
      const store = goalStore(goalDir);
      await postSteer(store, "s1", "The auth interface needs a ruling.");
      await store.appendRecord(
        { iteration: 1, step: "steer-routes", round: 1, actor: "script" },
        {
          ok: true,
          outcome: outcome({
            summary: "steer routes: s1=architect",
            steerRoutes: [{ steer: "s1", route: "architect" }],
          }),
        },
      );
      const beforeSeq = Math.max(
        0,
        ...(await store.listRecords()).map((record) => record.seq),
      );

      const second = new FakeHarness({ id: "fake" });
      second.script(
        (req, ctx) => {
          fs.writeFileSync(path.join(req.cwd!, "beta.txt"), "beta\n", "utf8");
          ctx.writeOutcome(
            outcome({
              ending: { ending: "integrate" },
              summary: "beta added",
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
          ctx.writeOutcome(
            outcome({
              summary: "goal met after ruling",
              decision: "done",
              forward: ["steer s1: ruled at the boundary"],
            }),
          );
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "architect" }) },
      );
      await expectDispatch(
        0,
        ["run", "--repo", repo.dir, "--goal", "demo", "--iterations", "1"],
        { harnesses: { fake: second } },
      );

      const records = await store.listRecords();
      const secondLaunch = records.filter((record) => record.seq > beforeSeq);
      const firstAgent = secondLaunch
        .filter((record) => record.actor === "agent")
        .sort((a, b) => a.seq - b.seq)[0];
      expect(firstAgent?.slug).toBe("beta");
      expect(firstAgent?.step).toBe("implement");
      for (const step of ["digest", "pm", "plancheck", "architect"]) {
        expect(
          secondLaunch.some(
            (record) =>
              record.actor === "agent" &&
              record.step === step &&
              record.seq < firstAgent!.seq,
          ),
        ).toBe(false);
      }
      const state = derive(await store.listTasks(), records);
      expect(state.tasks.beta!.status).toBe("merged");
      expect(
        secondLaunch
          .filter(
            (record) => record.actor === "agent" && record.step === "architect",
          )
          .map((record) => record.iteration),
      ).toEqual([2]);
      expect(fs.existsSync(path.join(goalDir, "mailbox/inbox/s1.md"))).toBe(
        false,
      );
      expect(
        fs.readFileSync(
          path.join(goalDir, "mailbox/outbox/steer-s1.md"),
          "utf8",
        ),
      ).toContain("ruled at the boundary");
    } finally {
      repo.cleanup();
    }
  });

  it("two recovery-sealed plancheck crashes leave ready work dispatching and the next checker round at 1", async () => {
    const { repo, goalDir } = await drainedAfterAlpha();
    try {
      const store = goalStore(goalDir);
      for (const round of [1, 2]) {
        await store.appendRecord(
          { iteration: 1, step: "plancheck", round, actor: "agent" },
          {
            ok: false,
            stop: { kind: "infra", cause: "crash" },
            cause: { kind: "infra", detail: "crash" },
            orphan: {
              reason: "record left unended by a dead launch",
              closedBy: "recovery",
              checkedAt: "2026-12-18T13:01:41.327Z",
            },
          },
        );
      }
      expect(nextCheckerRound(await store.listRecords(), undefined)).toBe(1);

      const second = new FakeHarness({ id: "fake" });
      second.script((req, ctx) => {
        fs.writeFileSync(path.join(req.cwd!, "beta.txt"), "beta\n", "utf8");
        ctx.writeOutcome(
          outcome({
            ending: { ending: "integrate" },
            summary: "beta added",
            changeSummary: "add beta.txt",
          }),
        );
        return fakeTurnResult(req);
      });
      second.script((req, ctx) => {
        ctx.writeOutcome(
          outcome({
            ending: { ending: "integrate" },
            summary: "beta approved",
            verdict: "approve",
            changeSummary: "add beta.txt",
          }),
        );
        return fakeTurnResult(req);
      });
      second.script(
        (req, ctx) => {
          ctx.writeOutcome(outcome({ summary: "goal done", decision: "done" }));
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "architect" }) },
      );
      await expectDispatch(
        0,
        ["run", "--repo", repo.dir, "--goal", "demo", "--iterations", "1"],
        { harnesses: { fake: second } },
      );

      const records = await store.listRecords();
      expect(
        records.filter(
          (r) =>
            r.iteration === 1 &&
            r.slug === "beta" &&
            r.actor === "agent" &&
            r.step === "implement",
        ),
      ).toHaveLength(1);
      expect(
        records.filter(
          (r) =>
            r.actor === "agent" && r.step === "architect" && r.iteration === 1,
        ),
      ).toHaveLength(1);
      expect(
        records
          .filter((r) => r.iteration === 2 && r.step === "plancheck")
          .map((r) => r.round),
      ).toEqual([1]);
      expect(
        records.filter(
          (r) =>
            r.actor === "agent" && r.step === "architect" && r.iteration === 2,
        ),
      ).toHaveLength(1);
    } finally {
      repo.cleanup();
    }
  });
});

describe("resume is normal dispatch — legacy records", () => {
  it("derives a store that still holds a resume-refused record", async () => {
    const { repo, goal } = setupFlowRepo();
    try {
      const runtime = await makeRuntime(repo, goal, {
        fake: new FakeHarness({ id: "fake" }),
      });
      await writeTask(runtime, task("a"));
      await runtime.store.appendRecord(
        { iteration: 1, step: "resume-refused", round: 1, actor: "script" },
        {
          ok: false,
          cause: {
            kind: "resume",
            detail: "iteration turn budget spent (2 of 2)",
          },
        },
      );

      const records = await runtime.store.listRecords();
      expect(records.some((r) => r.step === "resume-refused")).toBe(true);
      const state = derive(
        await runtime.store.listTasks(),
        records,
        runtime.configs.process.flows,
      );
      expect(state.goal).toBe("active");
      expect(state.tasks.a!.phase).toBe("implement");
    } finally {
      cleanupFlowRepo(repo);
    }
  });
});
