import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { derive, FRONT_STOP_STEP } from "../../src/kernel/derive.js";
import { expectDispatch } from "./e2e-helpers.js";
import {
  ALPHA,
  BETA,
  digestScoutTurn,
  digestSteerId,
  drainedAfterAlpha,
  goalStore,
  PLAN,
  queueDigestSteer,
  setupRepo,
} from "./resume-helpers.js";
import { whenTurn } from "./s2-helpers.js";
import { outcome } from "./test-env.js";

describe("resume guards — front-stop, unreadable hold and terminal", () => {
  registerResumeGuardsFrontStopHoldsAndTerminalPart1();
  registerResumeGuardsFrontStopHoldsAndTerminalPart2();
  registerResumeGuardsFrontStopHoldsAndTerminalPart3();
});

async function anIterationAllTasksTerminalGoesPart1(
  s: ReturnType<typeof setupRepo>,
) {
  const first = new FakeHarness({ id: "fake" });
  first.script((req, ctx) => {
    fs.writeFileSync(path.join(s.goalDir, "plan.md"), PLAN, "utf8");
    ctx.writeOutcome(outcome({ summary: "planned", decision: "continue" }));
    return fakeTurnResult(req);
  });
  first.script((req, ctx) => {
    fs.writeFileSync(path.join(s.taskDir, "alpha.md"), ALPHA, "utf8");
    fs.writeFileSync(path.join(s.taskDir, "beta.md"), BETA, "utf8");
    ctx.writeOutcome(outcome({ summary: "filed" }));
    return fakeTurnResult(req);
  });
  first.script((req, ctx) => {
    fs.writeFileSync(path.join(req.cwd!, "alpha.txt"), "alpha\n", "utf8");
    ctx.writeOutcome(
      outcome({ summary: "alpha added", changeSummary: "add alpha.txt" }),
    );
    return fakeTurnResult(req);
  });
  first.script((req, ctx) => {
    ctx.writeOutcome(
      outcome({
        summary: "alpha approved",
        verdict: "approve",
        changeSummary: "add alpha.txt",
      }),
    );
    return fakeTurnResult(req);
  });
  first.script((req, ctx) => {
    fs.writeFileSync(path.join(req.cwd!, "beta.txt"), "beta\n", "utf8");
    ctx.writeOutcome(
      outcome({ summary: "beta added", changeSummary: "add beta.txt" }),
    );
    return fakeTurnResult(req);
  });
  first.script((req, ctx) => {
    ctx.writeOutcome(
      outcome({
        summary: "beta approved",
        verdict: "approve",
        changeSummary: "add beta.txt",
      }),
    );
    return fakeTurnResult(req);
  });
  await expectDispatch(
    3,
    ["run", "--repo", s.repo.dir, "--goal", "demo", "--iterations", "1"],
    { harnesses: { fake: first } },
  );

  const mid = goalStore(s.goalDir);
  const midState = derive(await mid.listTasks(), await mid.listRecords());
  expect(midState.goal).toBe("active");

  return { midState };
}

async function anIterationAllTasksTerminalGoesPart2(
  s: ReturnType<typeof setupRepo>,
  scope: Awaited<ReturnType<typeof anIterationAllTasksTerminalGoesPart1>>,
) {
  const { midState } = scope;
  expect(midState.tasks.alpha!.status).toBe("merged");
  expect(midState.tasks.beta!.status).toBe("merged");

  const second = new FakeHarness({ id: "fake" });
  second.script((req, ctx) => {
    ctx.writeOutcome(outcome({ summary: "goal met", decision: "done" }));
    return fakeTurnResult(req);
  });
  await expectDispatch(
    0,
    ["run", "--repo", s.repo.dir, "--goal", "demo", "--iterations", "1"],
    { harnesses: { fake: second } },
  );

  const store = goalStore(s.goalDir);
  const records = await store.listRecords();
  const state = derive(await store.listTasks(), records);
  expect(state.goal).toBe("done");
  expect(
    records.filter(
      (r) => r.actor === "agent" && r.step === "architect" && r.iteration === 2,
    ).length,
  ).toBe(1);
}

function registerResumeGuardsFrontStopHoldsAndTerminalPart1(): void {
  it("a resume never writes a front-stop record", async () => {
    const { repo, goalDir } = await drainedAfterAlpha();
    try {
      const second = new FakeHarness({ id: "fake" });
      second.script((req, ctx) => {
        fs.writeFileSync(path.join(req.cwd!, "beta.txt"), "beta\n", "utf8");
        ctx.writeOutcome(
          outcome({ summary: "beta added", changeSummary: "add beta.txt" }),
        );
        return fakeTurnResult(req);
      });
      second.script((req, ctx) => {
        ctx.writeOutcome(
          outcome({
            summary: "beta approved",
            verdict: "approve",
            changeSummary: "add beta.txt",
          }),
        );
        return fakeTurnResult(req);
      });
      // The resumed pass is not budgeted: the boundary closes the goal.
      second.script(
        (req, ctx) => {
          ctx.writeOutcome(outcome({ summary: "goal met", decision: "done" }));
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "architect" }) },
      );
      await expectDispatch(
        0,
        ["run", "--repo", repo.dir, "--goal", "demo", "--iterations", "1"],
        { harnesses: { fake: second } },
      );

      const store = goalStore(goalDir);
      const records = await store.listRecords();
      const state = derive(await store.listTasks(), records);
      expect(state.tasks.beta!.status).toBe("merged");
      expect(records.filter((r) => r.step === FRONT_STOP_STEP)).toHaveLength(0);
    } finally {
      repo.cleanup();
    }
  }, 120_000);
}

function registerResumeGuardsFrontStopHoldsAndTerminalPart2(): void {
  it("a resumed iteration with unreadable holds gets the repair turn", async () => {
    const { repo, goalDir, taskDir } = await drainedAfterAlpha();
    try {
      fs.writeFileSync(
        path.join(goalDir, "mailbox/holds"),
        "not a directory\n",
        "utf8",
      );

      const second = new FakeHarness({ id: "fake" });
      queueDigestSteer(second, (req, ctx) => {
        const id = digestSteerId(req);
        fs.rmSync(path.join(goalDir, "mailbox/holds"), { force: true });
        fs.appendFileSync(
          path.join(taskDir, "beta.md"),
          "\nThe quarantined hold decides nothing.\n",
          "utf8",
        );
        ctx.writeOutcome(
          outcome({
            summary: `digest steer ${id}: the holds were repaired`,
            steerRoutes: [
              {
                steer: id,
                route: "task",
                answer: "the holds were repaired",
              },
            ],
          }),
        );
        return fakeTurnResult(req);
      });
      second.script(digestScoutTurn(goalDir, 1), {
        when: whenTurn({ step: "digest" }),
      });
      second.script((req, ctx) => {
        fs.writeFileSync(path.join(req.cwd!, "beta.txt"), "beta\n", "utf8");
        ctx.writeOutcome(
          outcome({ summary: "beta added", changeSummary: "add beta.txt" }),
        );
        return fakeTurnResult(req);
      });
      second.script((req, ctx) => {
        ctx.writeOutcome(
          outcome({
            summary: "beta approved",
            verdict: "approve",
            changeSummary: "add beta.txt",
          }),
        );
        return fakeTurnResult(req);
      });
      second.script(
        (req, ctx) => {
          ctx.writeOutcome(outcome({ summary: "goal met", decision: "done" }));
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "architect" }) },
      );
      second.script(
        (req, ctx) => {
          ctx.writeOutcome(outcome({ summary: "pm has nothing to add" }));
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "pm" }), fallback: true },
      );
      await expectDispatch(
        0,
        ["run", "--repo", repo.dir, "--goal", "demo", "--iterations", "3"],
        { harnesses: { fake: second } },
      );

      const store = goalStore(goalDir);
      const records = await store.listRecords();
      // The scan recorded the unreadable holds, so the resume ran the digest and
      // exactly one PM repair turn before dispatch.
      expect(
        records.filter(
          (r) => r.step === "hold-quarantine" && r.iteration === 1,
        ),
      ).toHaveLength(1);
      expect(
        records.filter(
          (r) =>
            r.actor === "agent" && r.step === "digest" && r.iteration === 1,
        ),
      ).toHaveLength(1);
      expect(
        records.filter(
          (r) => r.actor === "agent" && r.step === "pm" && r.iteration === 1,
        ),
      ).toHaveLength(2);
      const state = derive(await store.listTasks(), records);
      expect(state.tasks.beta!.status).toBe("merged");
      expect(state.goal).toBe("done");
    } finally {
      repo.cleanup();
    }
  }, 120_000);
}

function registerResumeGuardsFrontStopHoldsAndTerminalPart3(): void {
  it("an iteration with all tasks terminal goes to the boundary", async () => {
    const s = setupRepo();
    try {
      const scope1 = await anIterationAllTasksTerminalGoesPart1(s);
      await anIterationAllTasksTerminalGoesPart2(s, scope1);
    } finally {
      s.repo.cleanup();
    }
  }, 120_000);
}
