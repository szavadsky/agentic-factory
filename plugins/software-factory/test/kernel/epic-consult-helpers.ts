/** Shared setup for the parallel epic consult tests: a flag-on goal with two epics and drained dispatch state. */
import fs from "node:fs";
import path from "node:path";
import {
  FakeHarness,
  type FakeTurnHandler,
  fakeTurnIdentity,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { makeCause } from "../../src/kernel/cause.js";
import type { DispatchState } from "../../src/kernel/dispatch-types.js";
import { postSteer } from "../../src/kernel/mailbox.js";
import { PLAN_CHECK_STEP } from "../../src/kernel/plan-check.js";
import { LiveSteerSessions } from "../../src/kernel/sessions.js";
import type { KernelRuntime } from "../../src/kernel/types.js";
import { noBound } from "../helpers/consult-bound.js";
import { task } from "./helpers.js";
import {
  makeRuntime,
  setupFlowRepo,
  whenTurn,
  writeTask,
} from "./s2-helpers.js";
import { ALPHA_PLAN, BETA_PLAN, epicTask, GOAL_PLAN } from "./saga-helpers.js";
import { outcome } from "./test-env.js";

const FLAG_ON = {
  hierarchy: { depth: 2, allowParallelArchitectFlows: true },
};

/** `pmSteps` configures the PM flow; each step may name the `preassess` prompt. */
export async function goal(
  options: { tasks?: boolean; semaphores?: boolean; pmSteps?: unknown[] } = {},
) {
  const { repo, goal: name } = setupFlowRepo({
    process: options.pmSteps
      ? { ...FLAG_ON, pm: { steps: options.pmSteps } }
      : FLAG_ON,
    ...(options.semaphores
      ? {
          semaphores: [
            { name: "overall", max: 1 },
            { name: "harness-sem", max: 1 },
          ],
          limits: { overallSemaphore: "overall" },
          harnessSemaphores: { fake: "harness-sem" },
        }
      : {}),
  });
  if (options.pmSteps) {
    fs.mkdirSync(path.join(repo.dir, ".factory/prompts/top/initial"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(repo.dir, ".factory/prompts/top/initial/preassess.md"),
      "Assess the run before the derive turn.\n",
      "utf8",
    );
  }
  const harness = new FakeHarness({ id: "fake" });
  const runtime = await makeRuntime(repo, name, { fake: harness });
  const goalDir = runtime.store.goalDir;
  fs.mkdirSync(path.join(goalDir, "epics"), { recursive: true });
  fs.writeFileSync(path.join(goalDir, "plan.md"), GOAL_PLAN, "utf8");
  fs.writeFileSync(path.join(goalDir, "epics/alpha.md"), ALPHA_PLAN, "utf8");
  fs.writeFileSync(path.join(goalDir, "epics/beta.md"), BETA_PLAN, "utf8");
  if (options.tasks !== false) {
    await writeTask(runtime, task("alpha.build", { epic: "alpha" }));
    await writeTask(runtime, task("beta.build", { epic: "beta" }));
  }
  return { repo, runtime, harness, goalDir };
}

export function drainedState(
  runtime: KernelRuntime,
  epics: string[],
  opts: DispatchState["opts"] = { ...noBound },
) {
  const state: DispatchState = {
    runtime,
    opts,
    iteration: 1,
    taskTurnsStarted: 0,
    planCheckFindings: [],
    running: new Map(),
    started: new Set(),
    infra: new Map(),
    infraConsultedSlugs: new Set(),
    cancelled: false,
    epicDrains: new Map(),
    epicConsultsInFlight: new Set(),
    boundarySteers: new Set(),
    seenSteers: new Set(),
    holds: [],
    liveSteers: new LiveSteerSessions(),
    sleep: async () => {},
    now: Date.now,
    launchStartedAt: 0,
    launchSeqAfter: 0,
  };
  for (const epic of epics)
    state.epicDrains.set(epic, makeCause("boundary", `${epic} drained`));
  return state;
}

export const isSubarchitect = whenTurn({ step: "subarchitect" });
export const isPm = whenTurn({ step: "pm" });

export function decided(): FakeTurnHandler {
  return (req, ctx) => {
    ctx.writeOutcome(
      outcome({ summary: "alpha plan stands", decision: "done" }),
    );
    return fakeTurnResult(req);
  };
}

export const URGENT_ALPHA =
  "---\nepic: alpha\nurgent: true\n---\nStop the alpha rollout and consult me.\n";

/** A launch consult bound with `perEpic` units per epic; counts what each epic's consults spend. */
export function bound(perEpic: number) {
  const spentByEpic = new Map<string, number>();
  const counter = { spent: 0, spentByEpic };
  return {
    counter,
    consultBound: {
      hasUnit: (epic: string) => (spentByEpic.get(epic) ?? 0) < perEpic,
      spend: (epic: string) => {
        spentByEpic.set(epic, (spentByEpic.get(epic) ?? 0) + 1);
        counter.spent += 1;
      },
    },
  };
}

function working(): FakeTurnHandler {
  return (req, turned) => {
    const slug = fakeTurnIdentity(req).slug;
    if (slug === undefined) throw new Error("implement turn names no slug");
    fs.writeFileSync(path.join(req.cwd!, `${slug}.txt`), `${slug}\n`, "utf8");
    turned.writeOutcome(
      outcome({
        ending: { ending: "integrate" },
        summary: "implemented",
        changeSummary: `add ${slug}.txt`,
      }),
    );
    return fakeTurnResult(req);
  };
}

/** The PM files `alpha.next` for the epic. */
export function derivingPm(runtime: KernelRuntime): FakeTurnHandler {
  return (req, turned) => {
    // A merged slug is frozen (and boundary-archived to a stub); rewriting
    // it trips the frozen guard, so file only when the slug is absent.
    const file = path.join(runtime.store.tasks.dir, "alpha.next.md");
    if (!fs.existsSync(file)) {
      fs.writeFileSync(
        file,
        epicTask("alpha.next", "alpha", "next.txt"),
        "utf8",
      );
    }
    turned.writeOutcome(outcome({ summary: "filed alpha.next" }));
    return fakeTurnResult(req);
  };
}

/** A consult that answers the named snapshot steers and leaves the rest. */
export function answering(
  answers: Readonly<Record<string, string>>,
): FakeTurnHandler {
  return (req, turned) => {
    turned.writeOutcome(
      outcome({
        summary: "answered the snapshot's steer",
        decision: "done",
        steerAnswers: Object.entries(answers).map(([steer, answer]) => ({
          steer,
          answer,
        })),
      }),
    );
    return fakeTurnResult(req);
  };
}

/**
 * A flag-on goal where alpha's first task drops the urgent steers mid-wave,
 * so alpha drains while beta keeps dispatching.
 */
export async function midWaveDrain(
  consultBound: ReturnType<typeof bound>["consultBound"],
  steers: ReadonlyArray<readonly [string, string]> = [["s1", URGENT_ALPHA]],
) {
  const { repo, goal: name } = setupFlowRepo({
    process: { hierarchy: { depth: 2, allowParallelArchitectFlows: true } },
  });
  const harness = new FakeHarness({ id: "fake" });
  const runtime = await makeRuntime(repo, name, { fake: harness });
  const goalDir = runtime.store.goalDir;
  fs.mkdirSync(path.join(goalDir, "epics"), { recursive: true });
  fs.writeFileSync(path.join(goalDir, "plan.md"), GOAL_PLAN, "utf8");
  fs.writeFileSync(path.join(goalDir, "epics/alpha.md"), ALPHA_PLAN, "utf8");
  fs.writeFileSync(path.join(goalDir, "epics/beta.md"), BETA_PLAN, "utf8");
  await writeTask(runtime, task("alpha.build", { epic: "alpha" }));
  await writeTask(runtime, task("beta.build", { epic: "beta" }));
  await writeTask(
    runtime,
    task("beta.later", { epic: "beta", deps: ["beta.build"] }),
  );
  harness.script(
    async (req, turned) => {
      for (const [id, text] of steers) await postSteer(runtime.store, id, text);
      return working()(req, turned);
    },
    { when: whenTurn({ slug: "alpha.build", step: "implement" }) },
  );
  harness.script(working(), {
    when: whenTurn({ step: "implement" }),
    fallback: true,
  });
  harness.script(
    (req, turned) => {
      turned.writeOutcome(
        outcome({
          ending: { ending: "integrate" },
          summary: "approved",
          verdict: "approve",
          changeSummary: "approve change",
        }),
      );
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: "review" }), fallback: true },
  );
  harness.script(
    (req, turned) => {
      turned.writeOutcome(
        outcome({
          summary: "plan stands",
          planCheck: { verdict: "architect", evidence: [], followUps: [] },
        }),
      );
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: PLAN_CHECK_STEP }), fallback: true },
  );
  return { repo, runtime, harness, consultBound };
}

export const implemented = (harness: FakeHarness) =>
  harness.calls
    .filter(whenTurn({ step: "implement" }))
    .map((call) => fakeTurnIdentity(call).slug);

export const settle = (state: DispatchState) =>
  Promise.allSettled([...state.running.values()].map((r) => r.promise));
