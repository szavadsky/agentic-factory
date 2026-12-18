/**
 * Shared rig for the turn-outage-retry tests: a fake auth outage that puts a
 * runtime in wait-and-retry mode, plus the flow-repo step runner the outage
 * describes drive.
 */
import { expect } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  FakeHarness,
  fakeTurnResult,
  type FakeTurnHandler,
} from "../../src/harness/fake/index.js";
import { PLAN_CHECK_STEP } from "../../src/kernel/plan-check.js";
import type { KernelRuntime, StepRecord } from "../../src/kernel/types.js";
import { task } from "./helpers.js";
import {
  cleanupFlowRepo,
  type FlowRepoOptions,
  makeRuntime,
  setupFlowRepo,
  writeTask,
} from "./s2-helpers.js";
import { outcome } from "./test-env.js";

export const ALIASES = {
  architect: { harness: "fake", model: "fake-architect" },
  pm: { harness: "fake", model: "fake-pm" },
  digest: { harness: "fake", model: "fake-digest" },
  implementer: { harness: "fake", model: "fake-impl" },
  researcher: { harness: "fake", model: "fake-research" },
  reviewer: { harness: "fake", model: "fake-review" },
  qa: { harness: "fake", model: "fake-qa" },
  steward: { harness: "fake", model: "fake-steward" },
  "plan-checker": { harness: "fake", model: "fake-check" },
  intent: { harness: "fake", model: "fake-intent" },
  "plan-reviewer": { harness: "fake", model: "fake-plan-review" },
  "pack-preparer": { harness: "fake", model: "fake-pack-prep" },
};

/** Puts the runtime in wait-and-retry mode with a recording sleep. */
export function waitingOutage(runtime: KernelRuntime): number[] {
  runtime.configs.run.onInfra = "wait-and-retry";
  const sleeps: number[] = [];
  runtime.sleep = async (ms) => {
    sleeps.push(ms);
  };
  return sleeps;
}

/** A turn that stops on a provider auth outage. */
function authOutage(): FakeTurnHandler {
  return (req) =>
    fakeTurnResult(req, {
      stop: { kind: "infra", cause: "auth", details: "token outage" },
    });
}

type ScriptWhen = NonNullable<
  NonNullable<Parameters<FakeHarness["script"]>[1]>["when"]
>;

/**
 * Scripts three auth stops: a turn's in-turn fallback retries consume three
 * auth stops before the outage surfaces to the step.
 */
export function scriptAuthOutages(
  harness: FakeHarness,
  when: ScriptWhen,
): void {
  for (let attempt = 0; attempt < 3; attempt++) {
    harness.script(authOutage(), { when });
  }
}

/** One closed goal plan-check record, spending a goal `planCheckRounds` round. */
export async function seedGoalCheck(runtime: KernelRuntime): Promise<void> {
  await runtime.store.appendRecord(
    { iteration: 0, step: PLAN_CHECK_STEP, round: 1, actor: "agent" },
    {
      stop: { kind: "done" },
      outcome: outcome({
        summary: "plan progresses",
        planCheck: { verdict: "progress", evidence: [], followUps: [] },
      }),
    },
  );
}

/** Writes the beta task and its one-line goal plan. */
export async function betaPlan(runtime: KernelRuntime): Promise<void> {
  await writeTask(runtime, task("beta", { scope: ["beta.txt"] }));
  fs.writeFileSync(
    path.join(runtime.store.goalDir, "plan.md"),
    "# Plan\n\n- beta — Beta.\n",
    "utf8",
  );
}

/** The agent records for one step, in order. */
export async function stepRecords(runtime: KernelRuntime, step: string) {
  return (await runtime.store.listRecords()).filter(
    (record) => record.step === step && record.actor === "agent",
  );
}

/**
 * Asserts the outage trail: the last attempt finished with a done outcome,
 * and every earlier attempt stopped on infra without an outcome.
 */
export function expectOutageAttemptsThenDone(
  records: readonly StepRecord[],
): void {
  expect(records.at(-1)?.outcome?.status).toBe("done");
  for (const prior of records.slice(0, -1)) {
    expect(prior.stop?.kind).toBe("infra");
    expect(prior.outcome).toBeUndefined();
  }
}

/**
 * Runs one step in its own flow repo against a scripted auth outage: the step
 * waits, reruns the same turn, and the rerun is answered by `respond`.
 */
export async function outageStep<R>(opts: {
  when: ScriptWhen;
  respond: FakeTurnHandler;
  prepare?: (runtime: KernelRuntime) => Promise<void>;
  repo?: FlowRepoOptions;
  run: (runtime: KernelRuntime, sleeps: number[]) => Promise<R>;
}): Promise<{ result: R; sleeps: number[]; records: StepRecord[] }> {
  const { repo, goal } = setupFlowRepo({ aliases: ALIASES, ...opts.repo });
  try {
    const harness = new FakeHarness({ id: "fake" });
    const runtime = await makeRuntime(repo, goal, { fake: harness });
    await opts.prepare?.(runtime);
    const sleeps = waitingOutage(runtime);
    scriptAuthOutages(harness, opts.when);
    harness.script(opts.respond, { when: opts.when });
    const result = await opts.run(runtime, sleeps);
    return { result, sleeps, records: await runtime.store.listRecords() };
  } finally {
    cleanupFlowRepo(repo);
  }
}
