import { scriptKernelRoleFallbacks } from "./fake-defaults.js";
import {
  FakeHarness,
  fakeTurnIdentity,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { derive } from "../../src/kernel/derive.js";
import { runDispatch } from "../../src/kernel/dispatch.js";
import type { DispatchResult } from "../../src/kernel/dispatch-types.js";
import type {
  KernelRuntime,
  State,
  StepRecord,
  TaskFile,
} from "../../src/kernel/types.js";
import { noBound } from "../helpers/consult-bound.js";
import {
  cleanupFlowRepo,
  type FlowRepo,
  type FlowRepoOptions,
  goalCheckout,
  makeRuntime,
  setupFlowRepo,
  writeTask,
} from "./s2-helpers.js";
import { outcome } from "./test-env.js";

export interface DispatchScenarioContext extends FlowRepo {
  /** The goal's integration checkout, for outside-worktree assertions. */
  checkout: string;
  harness: FakeHarness;
  /** Set once dispatch owns the store, so a scripted turn can read it. */
  runtime?: KernelRuntime;
}

export interface DispatchScenarioResult extends DispatchScenarioContext {
  runtime: KernelRuntime;
  dispatch: DispatchResult;
  records: StepRecord[];
  state: State;
}

/**
 * One dispatch-iteration scenario: repo+goal setup, scripted turns, one
 * dispatch, derived state, then assertions. `prime` covers the rare
 * pre-dispatch store write (a sealed record a turn later tries to rewrite);
 * most scenarios only pass `script` and `assert`.
 */
export async function runDispatchScenario(opts: {
  repo?: FlowRepoOptions;
  tasks: TaskFile[];
  iteration?: number;
  script: (
    harness: FakeHarness,
    ctx: DispatchScenarioContext,
  ) => void | Promise<void>;
  prime?: (
    runtime: KernelRuntime,
    ctx: DispatchScenarioContext,
  ) => void | Promise<void>;
  assert: (result: DispatchScenarioResult) => void | Promise<void>;
}): Promise<void> {
  const setup = setupFlowRepo(opts.repo);
  try {
    const harness = new FakeHarness({ id: "fake" });
    const ctx: DispatchScenarioContext = {
      repo: setup.repo,
      goal: setup.goal,
      goalDir: setup.goalDir,
      recordsDir: setup.recordsDir,
      checkout: goalCheckout(setup.repo, setup.goal),
      harness,
    };
    await opts.script(harness, ctx);
    scriptKernelRoleFallbacks(harness);
    const runtime = await makeRuntime(setup.repo, setup.goal, {
      fake: harness,
    });
    ctx.runtime = runtime;
    await opts.prime?.(runtime, ctx);
    for (const file of opts.tasks) await writeTask(runtime, file);
    const dispatch = await runDispatch(runtime, {
      ...noBound,
      iteration: opts.iteration ?? 1,
    });
    const records = await runtime.store.listRecords();
    const state = derive(
      await runtime.store.listTasks(),
      records,
      runtime.configs.process.flows,
    );
    await opts.assert({
      repo: ctx.repo,
      goal: ctx.goal,
      goalDir: ctx.goalDir,
      recordsDir: ctx.recordsDir,
      checkout: ctx.checkout,
      harness,
      runtime,
      dispatch,
      records,
      state,
    });
  } finally {
    cleanupFlowRepo(setup.repo);
  }
}

/** Scripts one review turn that approves, adding `task.txt`. */
export function scriptReviewApprove(harness: FakeHarness): void {
  harness.script((req, ctx) => {
    ctx.writeOutcome(
      outcome({
        summary: "approved",
        verdict: "approve",
        changeSummary: "add task.txt",
      }),
    );
    return fakeTurnResult(req);
  });
}

/** Scripts one PM turn that notes a concern. */
export function scriptPmNote(harness: FakeHarness): void {
  harness.script(
    (req, ctx) => {
      ctx.writeOutcome(outcome({ summary: "concern noted" }));
      return fakeTurnResult(req);
    },
    {
      when: (req) => fakeTurnIdentity(req).step === "pm",
      fallback: true,
    },
  );
}
