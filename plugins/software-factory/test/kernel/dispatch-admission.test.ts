import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  FakeHarness,
  fakeTurnIdentity,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { derive } from "../../src/kernel/derive.js";
import { runDispatch } from "../../src/kernel/dispatch.js";
import { STOPPED_TASK_SETTLER_STEP } from "../../src/kernel/pending-signal.js";
import { createDrainController } from "../../src/kernel/signals.js";
import { ensureTaskWorktree } from "../../src/kernel/worktree.js";
import { noBound } from "../helpers/consult-bound.js";
import { scriptOrderedWork, type WorkTurn } from "./e2e-helpers.js";
import { causeText, task } from "./helpers.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  scriptSettler,
  scriptStallLeave,
  setupFlowRepo,
  writeTask,
} from "./s2-helpers.js";
import { runDispatchScenario } from "./scenario-helpers.js";
import { outcome } from "./test-env.js";

async function drainsFirstSignalFlightTaskPart1(
  repo: ReturnType<typeof setupFlowRepo>["repo"],
  goal: string,
) {
  const controller = createDrainController(() => Promise.resolve());
  const harness = new FakeHarness({ id: "fake" });
  const starts: string[] = [];
  for (let i = 0; i < 4; i += 1) {
    harness.script((req, ctx) => {
      const slug = path.basename(req.cwd!);
      const step = fakeTurnIdentity(req).step;
      if (step === "review") {
        ctx.writeOutcome(
          outcome({
            ending: { ending: "integrate" },
            summary: `${slug} approved`,
            verdict: "approve",
            changeSummary: `add ${slug}.txt`,
          }),
        );
      } else if (step === "qa") {
        ctx.writeOutcome(
          outcome({
            ending: { ending: "integrate" },
            summary: `${slug} qa accepted`,
            qa: { verdict: "accept" },
          }),
        );
      } else {
        starts.push(slug);
        if (slug === "a") controller.handleSignal("SIGINT");
        fs.writeFileSync(
          path.join(req.cwd!, `${slug}.txt`),
          `${slug}\n`,
          "utf8",
        );
        ctx.writeOutcome(
          outcome({
            ending: { ending: "integrate" },
            summary: `${slug} implemented`,
            changeSummary: `add ${slug}.txt`,
          }),
        );
      }
      return fakeTurnResult(req);
    });
  }

  const runtime = await makeRuntime(repo, goal, { fake: harness });
  await writeTask(runtime, task("a", { scope: ["a-area"] }));
  await writeTask(runtime, task("b", { scope: ["b-area"] }));

  const result = await runDispatch(runtime, {
    ...noBound,
    iteration: 1,
    signals: controller,
  });

  expect(result.reason).toBe("drained");

  return { harness, starts, runtime, result };
}

async function drainsFirstSignalFlightTaskPart2(
  scope: Awaited<ReturnType<typeof drainsFirstSignalFlightTaskPart1>>,
) {
  const { result, starts, harness, runtime } = scope;
  expect(result.cause).toEqual({
    kind: "boundary",
    detail: "signal: drain requested",
  });
  expect(starts).toEqual(["a"]);
  expect(harness.calls.length).toBe(3);
  const records = await runtime.store.listRecords();
  const state = derive(
    await runtime.store.listTasks(),
    records,
    runtime.configs.process.flows,
  );
  expect(state.tasks.a!.status).toBe("merged");
  expect(state.tasks.b!.status).toBe("ready");
  expect(state.tasks.b!.turns).toBe(0);
  expect(records.filter((r) => r.slug === "b")).toEqual([]);
}

function registerDispatchAdmissionPart5(): void {
  it("drains on the first signal: the in-flight task finishes its flow and no unstarted task starts", async () => {
    const { repo, goal } = setupFlowRepo({});
    const originalWarn = console.warn;
    console.warn = () => {};
    try {
      const scope1 = await drainsFirstSignalFlightTaskPart1(repo, goal);
      await drainsFirstSignalFlightTaskPart2(scope1);
    } finally {
      console.warn = originalWarn;
      cleanupFlowRepo(repo);
    }
  });
}

function registerDispatchAdmissionPart6(): void {
  it("keeps the second signal a hard stop: the aborted turn ends cancelled and nothing else starts", async () => {
    const { repo, goal } = setupFlowRepo({});
    const originalWarn = console.warn;
    console.warn = () => {};
    try {
      const controller = createDrainController(() => Promise.resolve());
      const harness = new FakeHarness({ id: "fake" });
      const starts: string[] = [];
      harness.script((req) => {
        const slug = path.basename(req.cwd!);
        starts.push(slug);
        controller.handleSignal("SIGINT");
        controller.handleSignal("SIGINT");
        return fakeTurnResult(req, { stop: { kind: "cancelled" } });
      });

      const runtime = await makeRuntime(repo, goal, { fake: harness });
      await writeTask(runtime, task("a", { scope: ["a-area"] }));
      await writeTask(runtime, task("b", { scope: ["b-area"] }));

      const result = await runDispatch(runtime, {
        ...noBound,
        iteration: 1,
        signals: controller,
      });

      expect(result.reason).toBe("cancelled");
      expect(starts).toEqual(["a"]);
      const records = await runtime.store.listRecords();
      const state = derive(
        await runtime.store.listTasks(),
        records,
        runtime.configs.process.flows,
      );
      expect(state.tasks.a!.status).not.toBe("merged");
      expect(state.tasks.b!.status).toBe("ready");
      expect(records.filter((r) => r.slug === "b")).toEqual([]);
      // The aborted turn settled and ended.
      const abortedTurn = records.find(
        (r) => r.slug === "a" && r.step === "implement",
      );
      expect(abortedTurn?.endedAt).toBeDefined();
      expect(abortedTurn?.stop).toEqual({ kind: "cancelled" });
    } finally {
      console.warn = originalWarn;
      cleanupFlowRepo(repo);
    }
  });
}

function registerScriptCrashBudgetPart1(): void {
  it("routes a deterministically throwing step to the settler after the same budget as a harness crash, across relaunches", async () => {
    const { repo, goal } = setupFlowRepo({});
    try {
      const scope = await scriptCrashBudgetFirstLaunch(repo, goal);
      await scriptCrashBudgetRelaunches(scope);
    } finally {
      cleanupFlowRepo(repo);
    }
  });
}

async function scriptCrashBudgetFirstLaunch(
  repo: ReturnType<typeof setupFlowRepo>["repo"],
  goal: string,
) {
  const harness = new FakeHarness({ id: "fake" });
  const throwing = () => {
    throw new Error("simulated pre-harness throw");
  };
  harness.script(throwing);
  harness.script(throwing);
  scriptSettler(harness, { summary: "park it", verdict: "reject" });
  scriptStallLeave(harness, ["alpha"]);
  const runtime = await makeRuntime(repo, goal, { fake: harness });
  await writeTask(runtime, task("alpha", { scope: ["alpha-area"] }));

  const first = await runDispatch(runtime, { ...noBound, iteration: 1 });
  expect(first.reason).toBe("infra");
  expect(causeText(first.cause)).toContain(
    "alpha: crash: simulated pre-harness throw",
  );
  // Script crashes count as a turn but never spend the iteration turn
  // budget: the drain still sees an unstarted task as free.
  expect(first.turns).toBe(0);
  const records = await runtime.store.listRecords();
  const state = derive(
    await runtime.store.listTasks(),
    records,
    runtime.configs.process.flows,
  );
  expect(state.tasks.alpha!.turns).toBe(1);
  expect(state.tasks.alpha!.phase).toBe("implement");
  expect(state.tasks.alpha!.park).toBeUndefined();

  return { harness, runtime };
}

async function scriptCrashBudgetRelaunches(
  scope: Awaited<ReturnType<typeof scriptCrashBudgetFirstLaunch>>,
) {
  const { harness, runtime } = scope;
  const second = await runDispatch(runtime, { ...noBound, iteration: 2 });
  expect(second.reason).toBe("infra");
  expect(second.turns).toBe(0);
  let records = await runtime.store.listRecords();
  const state = derive(
    await runtime.store.listTasks(),
    records,
    runtime.configs.process.flows,
  );
  expect(state.tasks.alpha!.turns).toBe(2);
  expect(state.tasks.alpha!.phase).toBe("stopped-task-settler");
  expect(state.tasks.alpha!.park).toBeUndefined();
  expect(state.tasks.alpha!.pendingSignal?.kind).toBe("infra");
  expect(state.tasks.alpha!.pendingSignal?.evidence).toContain("twice");
  const third = await runDispatch(runtime, { ...noBound, iteration: 3 });
  expect(third.reason).toBe("boundary");
  // two throws, two one-time infra consults (one leg each), the settler turn and the stall PM.
  expect(harness.calls).toHaveLength(6);
  records = await runtime.store.listRecords();
  const scriptCrashes = records.filter(
    (r) =>
      r.slug === "alpha" &&
      r.actor === "script" &&
      r.step === "implement" &&
      r.stop?.kind === "infra" &&
      r.stop.cause === "crash",
  );
  expect(scriptCrashes).toHaveLength(2);
  const settledAgentTurns = records.filter(
    (r) => r.slug === "alpha" && r.actor === "agent" && r.endedAt,
  );
  expect(settledAgentTurns.map((r) => r.step)).toEqual([
    STOPPED_TASK_SETTLER_STEP,
  ]);
}

function registerScriptCrashBudgetPart2(): void {
  it("logs a store failure from recordCrash instead of swallowing it", async () => {
    const originalWarn = console.warn;
    const warnings: string[] = [];
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map((a) => String(a)).join(" "));
    };
    let crashRecords = 0;
    try {
      await runDispatchScenario({
        tasks: [task("a", { scope: ["a-area"] })],
        script: (harness) => {
          harness.script(() => {
            throw new Error("simulated kill");
          });
        },
        prime: (runtime) => {
          const append = runtime.store.appendRecord.bind(runtime.store);
          // Only the crash record's append fails: the wave-end steward record is
          // not what this test is about.
          runtime.store.appendRecord = (async (
            meta: Parameters<typeof runtime.store.appendRecord>[0],
            end: Parameters<typeof runtime.store.appendRecord>[1],
          ) => {
            if (meta.step === "implement") {
              crashRecords += 1;
              throw new Error("store boom");
            }
            return append(meta, end);
          }) as typeof runtime.store.appendRecord;
        },
        assert: ({ dispatch }) => {
          expect(dispatch.reason).toBe("infra");
          expect(causeText(dispatch.cause)).toContain(
            "a: crash: simulated kill",
          );
          expect(causeText(dispatch.cause)).not.toContain("store boom");
          expect(crashRecords).toBe(1);
          expect(
            warnings.some(
              (w) =>
                w.includes("recordCrash") &&
                w.includes("store boom") &&
                w.includes("simulated kill"),
            ),
          ).toBe(true);
        },
      });
    } finally {
      console.warn = originalWarn;
    }
  });
}

function registerScriptCrashBudgetPart3(): void {
  it("logs a non-Error store failure with its text, never undefined", async () => {
    const originalWarn = console.warn;
    const warnings: string[] = [];
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map((a) => String(a)).join(" "));
    };
    try {
      await runDispatchScenario({
        tasks: [task("a", { scope: ["a-area"] })],
        script: (harness) => {
          harness.script(() => {
            throw new Error("simulated kill");
          });
        },
        prime: (runtime) => {
          const append = runtime.store.appendRecord.bind(runtime.store);
          runtime.store.appendRecord = (async (
            meta: Parameters<typeof runtime.store.appendRecord>[0],
            end: Parameters<typeof runtime.store.appendRecord>[1],
          ) => {
            if (meta.step === "implement") {
              const failure: unknown = "store string boom";
              throw failure;
            }
            return append(meta, end);
          }) as typeof runtime.store.appendRecord;
        },
        assert: ({ dispatch }) => {
          expect(dispatch.reason).toBe("infra");
          expect(causeText(dispatch.cause)).toContain(
            "a: crash: simulated kill",
          );
          const logged = warnings.find((w) => w.includes("recordCrash"));
          expect(logged).toBeDefined();
          expect(logged).toContain("store string boom");
          expect(logged).not.toContain("undefined");
        },
      });
    } finally {
      console.warn = originalWarn;
    }
  });
}

/** One real implement turn behind a task: started work with its own branch. */
async function seedStartedTask(
  repo: ReturnType<typeof setupFlowRepo>["repo"],
  runtime: Awaited<ReturnType<typeof makeRuntime>>,
  slug: string,
): Promise<void> {
  const worktree = await ensureTaskWorktree(
    runtime,
    task(slug, { scope: [`${slug}.txt`] }),
  );
  if (worktree.error) throw new Error(worktree.error);
  fs.writeFileSync(
    path.join(worktree.path, `${slug}.txt`),
    `${slug}\n`,
    "utf8",
  );
  repo.git(["add", "-A"], { cwd: worktree.path });
  repo.git(["commit", "-m", `${slug} work`], { cwd: worktree.path });
  const tree = repo
    .git(["rev-parse", "HEAD^{tree}"], { cwd: worktree.path })
    .stdout.trim();
  await runtime.store.appendRecord(
    {
      iteration: 1,
      slug,
      step: "implement",
      round: 1,
      actor: "agent",
      alias: "implementer",
      model: { id: "fake" },
    },
    {
      stop: { kind: "done" },
      commit: repo
        .git(["rev-parse", "HEAD"], { cwd: worktree.path })
        .stdout.trim(),
      tree,
      outcome: outcome({
        ending: { ending: "integrate" },
        summary: `${slug} implemented`,
      }),
    },
  );
  await runtime.store.appendRecord(
    { iteration: 1, slug, step: "checks", round: 1, actor: "script" },
    { ok: true, checks: [], tree },
  );
}

async function dispatchesStartedTaskFirst(): Promise<void> {
  const turns: WorkTurn[] = [];
  await runDispatchScenario({
    tasks: [
      task("alpha", { scope: ["alpha.txt"] }),
      task("beta", { scope: ["beta.txt"] }),
    ],
    script: (harness) => scriptOrderedWork(harness, turns),
    prime: (runtime, { repo }) => seedStartedTask(repo, runtime, "beta"),
    assert: ({ dispatch }) => {
      expect(dispatch.reason).toBe("boundary");
      expect(turns[0]).toEqual({ slug: "beta", step: "qa" });
    },
  });
}

async function dispatchesMostDependentsFirst(): Promise<void> {
  const turns: WorkTurn[] = [];
  const deps: Record<string, string[]> = {
    alpha: [],
    beta: [],
    gamma: [],
    delta: ["gamma"],
    epsilon: ["gamma"],
  };
  await runDispatchScenario({
    tasks: Object.entries(deps).map(([slug, taskDeps]) =>
      task(slug, { deps: taskDeps, scope: [`${slug}.txt`] }),
    ),
    script: (harness) => scriptOrderedWork(harness, turns),
    assert: ({ dispatch, state }) => {
      expect(dispatch.reason).toBe("boundary");
      expect(turns[0]).toEqual({ slug: "gamma", step: "implement" });
      expect(state.tasks.delta!.status).toBe("merged");
      expect(state.tasks.epsilon!.status).toBe("merged");
    },
  });
}

describe("dispatch admission", () => {
  it(
    "dispatches a started task before an unstarted one when one slot is free",
    dispatchesStartedTaskFirst,
  );
  it(
    "dispatches the unstarted task that unblocks the most dependents first",
    dispatchesMostDependentsFirst,
  );

  registerDispatchAdmissionPart5();

  registerDispatchAdmissionPart6();
});

describe("script crash budget", () => {
  registerScriptCrashBudgetPart1();

  registerScriptCrashBudgetPart2();

  registerScriptCrashBudgetPart3();
});
