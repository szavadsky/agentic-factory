import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  FakeHarness,
  type FakeTurnHandler,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { formatCause, makeCause } from "../../src/kernel/cause.js";
import { contextPackRelPath } from "../../src/kernel/context-pack.js";
import {
  mergeEpicDrains,
  recordEpicDrains,
  recordedEpicDrains,
} from "../../src/kernel/epic-drain-roster.js";
import { prepareIteration } from "../../src/kernel/launch-phases.js";
import type { GoalRun } from "../../src/kernel/launch-run.js";
import { postSteer } from "../../src/kernel/mailbox.js";
import { PLAN_CHECK_STEP } from "../../src/kernel/plan-check.js";
import { appendPark, scriptMeta } from "../../src/kernel/record.js";
import { createDrainController } from "../../src/kernel/signals.js";
import type { KernelRuntime, Outcome } from "../../src/kernel/types.js";
import {
  cleanup,
  launch,
  makeGoal,
  recordArchitect,
  storeOf,
  writeTask,
} from "./e2e-helpers.js";
import { deriveState } from "./helpers.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  setupFlowRepo,
  whenTurn,
} from "./s2-helpers.js";
import { ALPHA_PLAN, epicTask, GOAL_PLAN } from "./saga-helpers.js";
import { outcome } from "./test-env.js";

const FLAG_ON = { hierarchy: { depth: 2, allowParallelArchitectFlows: true } };
const FLAG_ON_YAML =
  "hierarchy:\n  depth: 2\n  allowParallelArchitectFlows: true\n";

const BRANCH_OUTCOME: Outcome = {
  status: "done",
  summary: "integration checkout on factory-v3",
  concerns: [],
  forward: [],
};

function writePlans(goalDir: string): void {
  fs.mkdirSync(path.join(goalDir, "epics"), { recursive: true });
  fs.writeFileSync(path.join(goalDir, "plan.md"), GOAL_PLAN, "utf8");
  fs.writeFileSync(path.join(goalDir, "epics/alpha.md"), ALPHA_PLAN, "utf8");
}

/** Alpha's status-only checker drains the epic: it finds alpha.build missing. */
const alphaCheck: FakeTurnHandler = (req, ctx) => {
  ctx.writeOutcome(
    outcome({
      summary: "alpha checked",
      planCheck: {
        verdict: "architect",
        evidence: [
          { item: "alpha.build", status: "missing", evidence: "alpha gap" },
        ],
        followUps: [],
      },
    }),
  );
  return fakeTurnResult(req);
};

type FakeTurnRequest = Parameters<FakeTurnHandler>[0];

/**
 * Matches only alpha's epic plan checker. The goal plan checker's prompt also
 * names the epic plans, but carries the goal plans line, so it must not
 * consume the epic scripts.
 */
const isRosterEpicCheck = (req: FakeTurnRequest): boolean =>
  whenTurn({ step: PLAN_CHECK_STEP })(req) &&
  req.prompt.includes("epics/alpha.md") &&
  !req.prompt.includes("- goal:");

/** The first launch's boundary and epic consults, ending iteration 1 drained. */
function scriptDrainedLaunch(goalDir: string, harness: FakeHarness): void {
  harness.script(
    (req, ctx) => {
      fs.appendFileSync(path.join(goalDir, "plan.md"), "\n## next\n", "utf8");
      ctx.writeOutcome(outcome({ summary: "consulted", decision: "continue" }));
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: "architect" }), fallback: true },
  );
  harness.script(alphaCheck, { when: isRosterEpicCheck });
  harness.script(alphaCheck, { when: isRosterEpicCheck });
  harness.script(
    (req, ctx) => {
      const epic = recordArchitect(req);
      if (epic !== undefined)
        fs.appendFileSync(
          path.join(goalDir, `epics/${epic}.md`),
          "\n## next\n",
          "utf8",
        );
      ctx.writeOutcome(
        outcome({ summary: "epic consulted", decision: "continue" }),
      );
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: "subarchitect" }), fallback: true },
  );
  for (const step of ["pm", "subarchitecthost"]) {
    harness.script(
      (req, ctx) => {
        ctx.writeOutcome(outcome({ summary: `${step} has nothing to add` }));
        return fakeTurnResult(req);
      },
      { when: whenTurn({ step }), fallback: true },
    );
  }
}

/** A fresh GoalRun as a relaunch builds it: no in-memory drain handoff. */
function relaunchRun(runtime: KernelRuntime): GoalRun {
  return {
    runtime,
    signals: createDrainController(),
    store: runtime.store,
    relaunch: true,
    iterations: 0,
    loopIndex: 0,
    epicConsults: 0,
    resumeForcedOff: false,
    launchStartedAt: Date.now(),
    launchSeqAfter: 0,
    recoveredRecords: 0,
  };
}

describe("drained-epic roster across a resume", () => {
  it("merge keeps carried drains, fresh cause wins same epic, no duplicates", () => {
    const carried = [
      { epic: "alpha", cause: makeCause("steer", "old alpha drain") },
      { epic: "beta", cause: makeCause("steer", "carried beta drain") },
    ];
    const fresh = [
      { epic: "alpha", cause: makeCause("steer", "fresh alpha drain") },
      { epic: "gamma", cause: makeCause("steer", "fresh gamma drain") },
    ];

    const merged = mergeEpicDrains(carried, fresh);

    expect(merged).toHaveLength(3);
    expect(merged.map(({ epic }) => epic).sort()).toEqual([
      "alpha",
      "beta",
      "gamma",
    ]);
    const byEpic = new Map(merged.map((drain) => [drain.epic, drain.cause]));
    expect(byEpic.get("alpha")).toEqual(fresh[0]!.cause);
    expect(formatCause(byEpic.get("alpha")!)).toContain("fresh alpha drain");
    expect(formatCause(byEpic.get("alpha")!)).not.toContain("old alpha drain");
    expect(byEpic.get("beta")).toEqual(carried[1]!.cause);
    expect(byEpic.get("gamma")).toEqual(fresh[1]!.cause);
  });

  it.skipIf(process.platform === "win32")(
    "names the iteration before the resumed front phase in its boundary pack",
    async () => {
      const goal = makeGoal({ processYaml: FLAG_ON_YAML });
      try {
        writePlans(goal.goalDir);
        writeTask(goal.goalDir, epicTask("alpha.build", "alpha", "alpha.txt"));
        const first = new FakeHarness({ id: "fake" });
        const firstRuntime = await makeRuntime(goal.repo, "demo", {
          fake: first,
        });
        // The parked task keeps dispatch from starting it. The epic plan checker
        // is what ends iteration 1 drained: the parallel consult now runs
        // mid-iteration at iterations: 1, so the epic ends drained from the
        // re-check's verdict after the consult, not from spent rounds.
        await appendPark(
          firstRuntime.store,
          { iteration: 0, slug: "alpha.build", round: 1, revision: 0 },
          makeCause("failed", "parked for the test"),
        );
        scriptDrainedLaunch(goal.goalDir, first);
        await launch(goal.repo, first, 1);

        const drained = recordedEpicDrains(
          await storeOf(goal).listRecords(),
          1,
        );
        expect(drained.map(({ epic }) => epic)).toEqual(["alpha"]);
        const cause = formatCause(drained[0]!.cause);
        expect(cause).toContain(
          "epic alpha plan checker: architect; alpha.build (missing): alpha gap",
        );

        // Iteration 2 died in its front phase after ingestion started: only the
        // persisted branch record remains, with no decision and no task turn.
        await storeOf(goal).appendRecord(scriptMeta(2, "branch"), {
          ok: true,
          outcome: BRANCH_OUTCOME,
        });

        const second = new FakeHarness({ id: "fake" });
        second.script(
          (req, ctx) => {
            ctx.writeOutcome(
              outcome({ summary: "goal met", decision: "done" }),
            );
            return fakeTurnResult(req);
          },
          { when: whenTurn({ step: "architect" }), fallback: true },
        );
        second.script(
          (req, ctx) => {
            ctx.writeOutcome(
              outcome({ summary: "epic consulted", decision: "continue" }),
            );
            return fakeTurnResult(req);
          },
          { when: whenTurn({ step: "subarchitect" }), fallback: true },
        );
        for (const step of ["pm", "subarchitecthost"]) {
          second.script(
            (req, ctx) => {
              ctx.writeOutcome(
                outcome({ summary: `${step} has nothing to add` }),
              );
              return fakeTurnResult(req);
            },
            { when: whenTurn({ step }), fallback: true },
          );
        }

        await launch(goal.repo, second, 1);

        const pack = fs.readFileSync(
          path.join(goal.goalDir, contextPackRelPath(2)),
          "utf8",
        );
        expect(pack).toContain(`- epic \`alpha\` drained: ${cause}`);
      } finally {
        cleanup(goal);
      }
    },
    90_000,
  );

  // Runs unconditionally on win32 (no skipIf) — the fixture is win32-applicable
  // because the held ready task is never started by dispatch (no task
  // worktree/landing), and no plan files are written so dispatch's epic checker
  // cannot re-drain alpha fresh and mask a dropped carry; the seeded cause is
  // the only drain that can appear.
  it("carries an interrupted work-phase alpha drain into the iteration-2 pack on relaunch (runs unconditionally on win32, no skip)", async () => {
    const goal = makeGoal({ processYaml: FLAG_ON_YAML });
    try {
      writeTask(goal.goalDir, epicTask("alpha.build", "alpha", "alpha.txt"));
      const second = new FakeHarness({ id: "fake" });
      const runtime = await makeRuntime(goal.repo, "demo", {
        fake: second,
      });

      // Seed interrupted work-phase state: the held ready alpha.build task
      // keeps dispatch from starting task work, iteration 1 stopped after the
      // architect decision, and alpha's drained cause was already recorded
      // for iteration 1. The resumed pass runs no boundary and starts no task
      // turn, so it gives the budget back and the next pass's boundary pack
      // (iteration 2) is where the carry must surface.
      await postSteer(
        runtime.store,
        "s1",
        "Hold alpha.build until the architect looks.",
      );
      fs.mkdirSync(path.join(runtime.store.goalDir, "mailbox/holds"), {
        recursive: true,
      });
      fs.writeFileSync(
        path.join(runtime.store.goalDir, "mailbox/holds/s1.yaml"),
        "slugs: [alpha.build]\ngoal: false\n",
        "utf8",
      );
      const planned = await runtime.store.startRecord({
        iteration: 1,
        step: "architect",
        round: 1,
        actor: "agent",
      });
      await planned.finish({
        ok: true,
        outcome: {
          status: "done",
          summary: "planned",
          decision: "continue",
          concerns: [],
          forward: [],
        },
      });
      const carriedCause = makeCause(
        "steer",
        "carried alpha drain from interrupted dispatch",
      );
      const drained = [{ epic: "alpha", cause: carriedCause }];
      await recordEpicDrains(runtime.store, 1, drained);

      const before = await deriveState(runtime);
      expect(before.interrupted).toBe(true);
      const work = await prepareIteration(relaunchRun(runtime), before);
      expect(work.resume).toBe(true);
      expect(work.resumePhase).toBe("work");
      expect(work.iteration).toBe(1);
      expect(work.previousDrainedEpics).toEqual(drained);
      expect(recordedEpicDrains(await runtime.store.listRecords(), 1)).toEqual(
        drained,
      );

      second.script(
        (req, ctx) => {
          ctx.writeOutcome(outcome({ summary: "goal met", decision: "done" }));
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "architect" }), fallback: true },
      );
      second.script(
        (req, ctx) => {
          ctx.writeOutcome(
            outcome({ summary: "epic consulted", decision: "continue" }),
          );
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "subarchitect" }), fallback: true },
      );
      for (const step of ["pm", "subarchitecthost"]) {
        second.script(
          (req, ctx) => {
            ctx.writeOutcome(
              outcome({ summary: `${step} has nothing to add` }),
            );
            return fakeTurnResult(req);
          },
          { when: whenTurn({ step }), fallback: true },
        );
      }

      await launch(goal.repo, second, 1);

      const records = await storeOf(goal).listRecords();
      expect(recordedEpicDrains(records, 1)).toEqual(drained);
      const cause = formatCause(carriedCause);
      expect(cause).toContain("carried alpha drain from interrupted dispatch");
      const pack = fs.readFileSync(
        path.join(goal.goalDir, contextPackRelPath(2)),
        "utf8",
      );
      expect(pack).toContain(`- epic \`alpha\` drained: ${cause}`);
    } finally {
      cleanup(goal);
    }
  }, 120_000);

  it("keeps a work-phase resume on its own iteration's roster", async () => {
    const { repo, goal } = setupFlowRepo({ process: FLAG_ON, limits: {} });
    try {
      const runtime = await makeRuntime(repo, goal, {
        fake: new FakeHarness({ id: "fake" }),
      });
      writeTask(
        runtime.store.goalDir,
        epicTask("alpha.build", "alpha", "alpha.txt"),
      );
      const planned = await runtime.store.startRecord({
        iteration: 1,
        step: "architect",
        round: 1,
        actor: "agent",
      });
      await planned.finish({
        ok: true,
        outcome: {
          status: "done",
          summary: "planned",
          decision: "continue",
          concerns: [],
          forward: [],
        },
      });
      const drained = [
        { epic: "alpha", cause: makeCause("steer", "s1 marked urgent") },
      ];
      await recordEpicDrains(runtime.store, 1, drained);

      const before = await deriveState(runtime);
      expect(before.interrupted).toBe(true);
      const work = await prepareIteration(relaunchRun(runtime), before);
      expect(work.resume).toBe(true);
      expect(work.resumePhase).toBe("work");
      expect(work.iteration).toBe(1);
      expect(work.previousDrainedEpics).toEqual(drained);

      // The next pass dies after iteration 2's branch step; its relaunch is a
      // front-phase resume and still owes the iteration-1 roster.
      await runtime.store.appendRecord(scriptMeta(2, "branch"), {
        ok: true,
        outcome: BRANCH_OUTCOME,
      });
      const frontBefore = await deriveState(runtime);
      expect(frontBefore.interrupted).toBe(true);
      const front = await prepareIteration(relaunchRun(runtime), frontBefore);
      expect(front.resume).toBe(true);
      expect(front.resumePhase).toBe("front");
      expect(front.iteration).toBe(2);
      expect(front.previousDrainedEpics).toEqual(drained);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);
});
