import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { removeTreeSync } from "../../src/core/fs-retry.js";
import {
  FakeHarness,
  fakeTurnIdentity,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { runDispatch } from "../../src/kernel/dispatch.js";
import { postSteer } from "../../src/kernel/mailbox.js";
import { scriptMeta } from "../../src/kernel/record.js";
import { spikeReportPath } from "../../src/kernel/spike-report-ref.js";
import { PLAN_CHECK_ROUTES_STEP } from "../../src/kernel/steps.js";
import type { KernelRuntime } from "../../src/kernel/types.js";
import { cause, task } from "./helpers.js";
import { promptWithFolder } from "./launch-folder-helpers.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  scriptStallLeave,
  scriptWork,
  setupFlowRepo,
  whenTurn,
  writeTask,
} from "./s2-helpers.js";
import { runDispatchScenario } from "./scenario-helpers.js";
import { writeHold } from "./steer-helpers.js";
import { blocked, outcome } from "./test-env.js";

const PLAN = "# Plan\n\n## alpha\nDo alpha.\n";

/** The plan a mid-run dispatch starts from before the steer adds a task. */
const MIDRUN_PLAN = "# Plan\n\nNo tasks filed yet.\n";

function stepsCalled(harness: FakeHarness, step: string): number {
  return harness.calls.filter((call) => fakeTurnIdentity(call).step === step)
    .length;
}

function writePlan(runtime: KernelRuntime, text: string): void {
  fs.writeFileSync(path.join(runtime.store.goalDir, "plan.md"), text, "utf8");
}

function registerDispatchPassSignalsPart1(): void {
  it("dispatches a task a steer PM turn created within the same pass, and its turns are the only ones counted", async () => {
    await runDispatchScenario({
      tasks: [],
      script: (harness) => scriptWork(harness),
      prime: async (runtime, { harness }) => {
        // Mid-run dispatch: the first architect flow already delivered a plan, so
        // the steer takes the PM's steer-routing turn.
        writePlan(runtime, MIDRUN_PLAN);
        await postSteer(runtime.store, "s1", "Add gamma.");
        harness.script(
          (req, ctx) => {
            fs.writeFileSync(
              path.join(runtime.store.tasksDir, "gamma.md"),
              [
                "---",
                "slug: gamma",
                "title: gamma",
                "flow: implement-review",
                "deps: []",
                "scope: [gamma.txt]",
                "source: 'steer: s1'",
                "---",
                "",
                "Add gamma.",
                "Done when: gamma exists.",
                "",
              ].join("\n"),
              "utf8",
            );
            writeHold(runtime, "s1", []);
            ctx.writeOutcome(
              outcome({
                summary: "wrote gamma for s1",
                steerRoutes: [
                  { steer: "s1", route: "task", answer: "gamma written" },
                ],
              }),
            );
            return fakeTurnResult(req);
          },
          { when: whenTurn({ step: "pm" }) },
        );
      },
      // No task existed when the pass began: only re-deriving after the steer
      // PM turn lets gamma run before the boundary.
      assert: ({ dispatch, harness, records, state }) => {
        expect(dispatch.reason).toBe("boundary");
        expect(stepsCalled(harness, "pm")).toBe(1);
        for (const step of ["implement", "qa", "review"]) {
          expect(
            records.some((r) => r.slug === "gamma" && r.step === step),
          ).toBe(true);
        }
        expect(state.tasks.gamma!.status).toBe("merged");
        // gamma's implement, QA and review; the PM turn, checks and merge add none.
        expect(dispatch.taskTurnsStarted).toBe(3);
      },
    });
  });

  it("counts only implement, QA and review turns: checks, merge, finish, techlead and boundary work do not count", async () => {
    await runDispatchScenario({
      repo: { limits: { planCheckRounds: 1 } },
      tasks: [
        task("alpha", { scope: ["alpha.txt"] }),
        task("probe", { kind: "spike", flow: "spike", scope: ["probe.txt"] }),
        // A pending task behind a missing dep keeps open work at exhaustion, so
        // the tech lead has something to judge.
        task("beta", { deps: ["ghost"], scope: ["beta.txt"] }),
      ],
      script: (harness) => scriptWork(harness),
      prime: (runtime) => writePlan(runtime, PLAN),
      assert: ({ dispatch, harness, records }) => {
        expect(dispatch.reason).toBe("boundary");
        const ran = (step: string, slug?: string) =>
          records.some(
            (r) => r.step === step && (slug === undefined || r.slug === slug),
          );
        // Script steps ran for both flows, and the tech lead took a turn.
        expect(ran("checks", "alpha")).toBe(true);
        expect(ran("merge", "alpha")).toBe(true);
        expect(ran("finish", "probe")).toBe(true);
        expect(stepsCalled(harness, "techlead")).toBe(1);
        // alpha ran implement, QA and review; the spike ran implement and review.
        expect(
          records.filter(
            (r) =>
              r.actor === "agent" &&
              (r.step === "implement" ||
                r.step === "qa" ||
                r.step === "review"),
          ),
        ).toHaveLength(5);
        expect(dispatch.taskTurnsStarted).toBe(5);
        // A spike's implement turn opens with the report commit: the kernel
        // hands the implementer prompt the task's report path.
        const probeTurn = harness.calls.find((call) => {
          const identity = fakeTurnIdentity(call);
          return identity.slug === "probe" && identity.step === "implement";
        });
        expect(probeTurn ? promptWithFolder(probeTurn) : undefined).toContain(
          spikeReportPath("probe"),
        );
      },
    });
  });
}

function registerDispatchPassSignalsPart2(): void {
  it("spends no tech lead turn when every task landed", async () => {
    await runDispatchScenario({
      repo: { limits: { planCheckRounds: 2 } },
      tasks: [task("alpha", { scope: ["alpha.txt"] })],
      script: (harness) => scriptWork(harness),
      prime: (runtime) => writePlan(runtime, PLAN),
      assert: ({ dispatch, harness }) => {
        expect(dispatch.reason).toBe("boundary");
        expect(stepsCalled(harness, "techlead")).toBe(0);
        expect(dispatch.planCheck).toBeUndefined();
      },
    });
  });
}

function registerDispatchPassSignalsPart3(): void {
  it("stalls a park that shares its iteration with a merge", async () => {
    await runDispatchScenario({
      tasks: [
        task("alpha", { scope: ["alpha.txt"] }),
        task("beta", { scope: ["beta.txt"] }),
      ],
      script: (harness, ctx) => {
        scriptWork(harness);
        harness.script(
          (req, ctx) => {
            ctx.writeOutcome(outcome(blocked("runner crashed mid-turn")));
            return fakeTurnResult(req);
          },
          { when: whenTurn({ slug: "beta", step: "implement" }) },
        );
        scriptStallLeave(harness, ["beta"], undefined, () => ctx.runtime);
      },
      prime: (runtime) =>
        writePlan(runtime, "# Plan\n\n- alpha — Alpha.\n- beta — Beta.\n"),
      assert: ({ dispatch, records }) => {
        expect(dispatch.reason).toBe("boundary");
        expect(
          records.some(
            (r) => r.step === "merge" && r.slug === "alpha" && r.ok === true,
          ),
        ).toBe(true);
        // The wave merged alpha and still parked beta; the stall turn owns it.
        const stalls = records.filter(
          (r) => r.step === "stall-routes" && r.endedAt,
        );
        expect(stalls).toHaveLength(1);
        expect(stalls[0]!.outcome?.stallRoutes).toEqual([
          {
            slug: "beta",
            action: "leave",
            reason: "left for the architect",
          },
        ]);
      },
    });
  });
}

function registerDispatchPassSignalsPart4(): void {
  it("reports taskTurnsStarted 0 when nothing ran", async () => {
    await runDispatchScenario({
      tasks: [],
      script: () => {},
      assert: ({ dispatch, harness }) => {
        expect(dispatch.reason).toBe("boundary");
        expect(dispatch.taskTurnsStarted).toBe(0);
        expect(dispatch.allReadyHeld).toBe(false);
        expect(harness.calls).toHaveLength(0);
      },
    });
  });
}

function registerDispatchPassSignalsPart5(): void {
  it("carries the iteration's latest techlead verdict once the rounds are exhausted", async () => {
    await runDispatchScenario({
      repo: { limits: { planCheckRounds: 2 } },
      // Open work: without it the tech lead is not called and there is no
      // verdict to carry.
      tasks: [task("beta", { deps: ["ghost"], scope: ["beta.txt"] })],
      script: () => {},
      prime: async (runtime) => {
        writePlan(runtime, PLAN);
        // An older architect verdict, then two spent wave-end rounds that sent
        // work back; the newest completed verdict is progress.
        await runtime.store.appendRecord(
          {
            iteration: 1,
            step: "techlead",
            round: 1,
            actor: "agent",
            alias: "tech-lead",
            model: { id: "fake" },
          },
          {
            ok: true,
            outcome: outcome({
              summary: "checked architect",
              planCheck: { verdict: "architect", evidence: [], followUps: [] },
            }),
          },
        );
        for (const round of [2, 3]) {
          await runtime.store.appendRecord(
            {
              iteration: 1,
              step: "techlead",
              round,
              actor: "agent",
              alias: "tech-lead",
              model: { id: "fake" },
              planCheckOrigin: "wave-end",
            },
            {
              ok: true,
              outcome: outcome({
                summary: `sent work back in round ${round}`,
                planCheck: {
                  verdict: "progress",
                  evidence: [],
                  followUps: [
                    { kind: "amend", slug: "beta", reason: "fix beta" },
                  ],
                  concerns: [],
                },
              }),
            },
          );
          await runtime.store.appendRecord(
            scriptMeta(1, PLAN_CHECK_ROUTES_STEP, { round }),
            {
              ok: true,
              outcome: outcome({
                summary: `continued beta in round ${round}`,
                planCheckRoutes: [
                  { slug: "beta", action: "continue", reason: "fix beta" },
                ],
              }),
            },
          );
        }
      },
      // No further tech lead turn ran; the newest record, not the older one, wins.
      assert: ({ dispatch, harness }) => {
        expect(stepsCalled(harness, "techlead")).toBe(0);
        expect(dispatch.planCheck).toBe("progress");
      },
    });
  });
}

function registerDispatchPassSignalsPart6(): void {
  it("reports allReadyHeld when a pending steer holds every ready task, and not when the hold has expired", async () => {
    const { repo, goal } = setupFlowRepo({});
    try {
      const harness = new FakeHarness({ id: "fake" });
      scriptWork(harness);
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      await writeTask(runtime, task("a", { scope: ["a-area"] }));
      await writeTask(runtime, task("b", { scope: ["b-area"] }));

      // The hold names both tasks, but s1 is not pending: the hold is expired.
      writeHold(runtime, "s1", ["a", "b"]);
      const expired = await runDispatch(runtime, { iteration: 1 });
      expect(expired.reason).toBe("boundary");
      expect(expired.allReadyHeld).toBe(false);
      expect(expired.taskTurnsStarted).toBe(6);
    } finally {
      cleanupFlowRepo(repo);
    }

    const held = setupFlowRepo();
    try {
      const harness = new FakeHarness({ id: "fake" });
      scriptWork(harness);
      const runtime = await makeRuntime(held.repo, held.goal, {
        fake: harness,
      });
      await writeTask(runtime, task("a", { scope: ["a-area"] }));
      await writeTask(runtime, task("b", { scope: ["b-area"] }));
      await postSteer(runtime.store, "s1", "Hold a and b.");
      writeHold(runtime, "s1", ["a", "b"]);

      const result = await runDispatch(runtime, {
        iteration: 1,
        seenSteers: ["s1"],
      });

      expect(result.reason).toBe("boundary");
      expect(result.cause).toEqual(cause("steer: s1 holds a, b"));
      expect(result.allReadyHeld).toBe(true);
      expect(result.taskTurnsStarted).toBe(0);
      expect(harness.calls).toHaveLength(0);
    } finally {
      cleanupFlowRepo(held.repo);
    }
  });
}

function registerDispatchPassSignalsPart7(): void {
  it("ends the iteration as an infra stop when the inbox becomes unreadable during a long turn", async () => {
    const { repo, goal } = setupFlowRepo({});
    try {
      const harness = new FakeHarness({ id: "fake" });
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      await writeTask(runtime, task("alpha", { scope: ["alpha.txt"] }));
      const inbox = path.join(runtime.store.goalDir, "mailbox/inbox");

      // The pass that admitted this turn read the inbox; only the watch's own
      // timer sees the breakage while the turn is still in flight.
      harness.script(
        async (req, ctx) => {
          removeTreeSync(inbox);
          fs.writeFileSync(inbox, "not a mailbox\n", "utf8");
          await new Promise((resolve) => setTimeout(resolve, 200));
          fs.writeFileSync(path.join(req.cwd!, "alpha.txt"), "alpha\n", "utf8");
          ctx.writeOutcome(
            outcome({
              ending: { ending: "integrate" },
              summary: "alpha implemented",
            }),
          );
          return fakeTurnResult(req);
        },
        { when: whenTurn({ slug: "alpha", step: "implement" }) },
      );

      const result = await runDispatch(runtime, {
        iteration: 1,
        steerWatchTickMs: 20,
      });

      expect(result.reason).toBe("infra");
      expect(result.cause?.detail).toContain("steer watch:");
      const records = await runtime.store.listRecords();
      expect(
        records.some((r) => r.slug === "alpha" && r.step === "review"),
      ).toBe(false);
    } finally {
      cleanupFlowRepo(repo);
    }
  });
}

function registerDispatchPassSignalsPart8(): void {
  const appendReview = async (runtime: KernelRuntime) => {
    await runtime.store.appendRecord(
      {
        iteration: 1,
        step: "techlead",
        round: 1,
        actor: "agent",
        planCheckOrigin: "execution-review",
      },
      {
        ok: true,
        outcome: outcome({
          summary: "reviewed",
          executionReview: {
            decisions: [],
            concerns: [],
            consult: "brief",
            ask: "which store?",
          },
        }),
      },
    );
  };

  it("keeps running and startable work going with a call pending", async () => {
    await runDispatchScenario({
      tasks: [task("alpha", { scope: ["alpha.txt"] })],
      script: (harness) => scriptWork(harness),
      prime: async (runtime) => {
        await appendReview(runtime);
      },
      assert: ({ dispatch, state, harness }) => {
        expect(state.tasks.alpha?.status).toBe("merged");
        expect(stepsCalled(harness, "implement")).toBeGreaterThan(0);
        expect(dispatch.reason).toBe("boundary");
      },
    });
  });

  it("routes the wave end to the boundary without a plan check turn when a call is pending", async () => {
    await runDispatchScenario({
      tasks: [task("alpha", { deps: ["missing"], scope: ["alpha.txt"] })],
      script: () => {},
      prime: async (runtime) => {
        writePlan(runtime, PLAN);
        await appendReview(runtime);
      },
      assert: ({ dispatch, harness }) => {
        expect(dispatch.reason).toBe("boundary");
        expect(dispatch.cause?.detail).toContain("which store?");
        expect(stepsCalled(harness, "techlead")).toBe(0);
      },
    });
  });
}

describe("dispatch pass signals", () => {
  registerDispatchPassSignalsPart1();

  registerDispatchPassSignalsPart2();

  registerDispatchPassSignalsPart3();

  registerDispatchPassSignalsPart4();

  registerDispatchPassSignalsPart5();

  registerDispatchPassSignalsPart6();

  registerDispatchPassSignalsPart7();

  registerDispatchPassSignalsPart8();
});
