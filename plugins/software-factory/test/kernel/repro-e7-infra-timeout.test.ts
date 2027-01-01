import { describe, expect, it } from "bun:test";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { derive } from "../../src/kernel/derive.js";
import { runDispatch } from "../../src/kernel/dispatch.js";
import { STOPPED_TASK_SETTLER_STEP } from "../../src/kernel/pending-signal.js";
import type { TmpRepo } from "../helpers/tmp-repo.js";
import { causeText, task } from "./helpers.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  scriptSettler,
  scriptStallLeave,
  setupFlowRepo,
  whenTurn,
  writeTask,
} from "./s2-helpers.js";

/**
 * E7 inverted: an infra timeout or crash counts as a turn and, on its second
 * repeat of one step, raises the signal the settler answers (a crash retries
 * promptly within the launch first, so its signal is raised and answered in
 * that same dispatch), so a launch never re-dispatches a deterministically
 * failing step without bound. A reported quota/auth stop is not timeout/crash
 * and still counts nothing.
 */
describe("E7 inverted — infra timeouts and crashes count as turn repeats", () => {
  for (const cause of ["timeout", "crash"] as const) {
    it(`raises the infra signal on the same step after two ${cause} stops`, async () => {
      const { repo, goal } = setupFlowRepo({});
      try {
        const scope1 = await parksInfraRepeatPart1(repo, goal, cause);
        await parksInfraRepeatPart2(scope1);
      } finally {
        cleanupFlowRepo(repo);
      }
    });
  }

  it("defers a quota stop without spending the turn budget", async () => {
    const { repo, goal } = setupFlowRepo({});
    try {
      const scope1 = await defersQuotaStopPart1(repo, goal);
      await defersQuotaStopPart2(scope1);
    } finally {
      cleanupFlowRepo(repo);
    }
  });
});

async function parksInfraRepeatPart1(
  repo: TmpRepo,
  goal: string,
  cause: "timeout" | "crash",
) {
  const harness = new FakeHarness({ id: "fake" });
  harness.script((req) =>
    fakeTurnResult(req, {
      stop: {
        kind: "infra",
        cause,
        details: cause === "timeout" ? "idle 30m" : "session not found",
      },
    }),
  );
  harness.script((req) =>
    fakeTurnResult(req, {
      stop: {
        kind: "infra",
        cause,
        details: cause === "timeout" ? "idle 30m" : "session not found",
      },
    }),
  );
  scriptSettler(harness, { summary: "park it", verdict: "reject" });
  scriptStallLeave(harness, ["alpha"]);
  const runtime = await makeRuntime(repo, goal, { fake: harness });
  await writeTask(runtime, task("alpha", { scope: ["alpha.txt"] }));

  if (cause === "timeout") {
    const first = await runDispatch(runtime, { iteration: 1 });
    expect(first.reason).toBe("infra");
    const records = await runtime.store.listRecords();
    const state = derive(
      await runtime.store.listTasks(),
      records,
      runtime.configs.process.flows,
    );
    expect(state.tasks.alpha!.turns).toBe(1);
    expect(state.tasks.alpha!.phase).toBe("implement");
    expect(state.tasks.alpha!.park).toBeUndefined();
    return { runtime, harness, cause, settled: false };
  }

  const first = await runDispatch(runtime, { iteration: 1 });
  expect(first.reason).toBe("boundary");
  await assertInfraSettledPark(runtime, harness, cause);
  return { runtime, harness, cause, settled: true };
}

async function parksInfraRepeatPart2(
  scope: Awaited<ReturnType<typeof parksInfraRepeatPart1>>,
): Promise<void> {
  const { runtime, harness, cause, settled } = scope;
  if (!settled) {
    // The second launch raises the signal and stops on the settler step; the
    // next launch hands it to the settler, whose reject parks the task; the
    // stopped step is never re-dispatched.
    const second = await runDispatch(runtime, { iteration: 2 });
    expect(second.reason).toBe("infra");
    const records = await runtime.store.listRecords();
    const state = derive(
      await runtime.store.listTasks(),
      records,
      runtime.configs.process.flows,
    );
    expect(state.tasks.alpha!.turns).toBe(2);
    expect(state.tasks.alpha!.phase).toBe(STOPPED_TASK_SETTLER_STEP);
    expect(state.tasks.alpha!.park).toBeUndefined();
    expect(state.tasks.alpha!.pendingSignal).toEqual({
      kind: "infra",
      evidence: `implement reported ${cause}: ${cause === "timeout" ? "idle 30m" : "session not found"} twice`,
    });
    const third = await runDispatch(runtime, { iteration: 3 });
    expect(third.reason).toBe("boundary");
  }
  await assertInfraSettledPark(runtime, harness, cause);
}

async function assertInfraSettledPark(
  runtime: Awaited<ReturnType<typeof makeRuntime>>,
  harness: FakeHarness,
  cause: "timeout" | "crash",
): Promise<void> {
  expect(harness.calls).toHaveLength(4);
  const records = await runtime.store.listRecords();
  expect(
    records.filter(
      (r) => r.slug === "alpha" && r.step === STOPPED_TASK_SETTLER_STEP,
    ),
  ).toHaveLength(1);
  const turns = records.filter(
    (r) => r.slug === "alpha" && r.actor === "agent",
  );
  expect(turns).toHaveLength(3);
  const state = derive(
    await runtime.store.listTasks(),
    records,
    runtime.configs.process.flows,
  );
  expect(state.tasks.alpha!.status).toBe("parked");
  expect(state.tasks.alpha!.phase).toBe("done");
  expect(state.tasks.alpha!.cause?.kind).toBe("infra");
  expect(causeText(state.tasks.alpha!.cause)).toContain(
    `implement reported ${cause}: ${cause === "timeout" ? "idle 30m" : "session not found"} twice`,
  );
}

async function defersQuotaStopPart1(repo: TmpRepo, goal: string) {
  const harness = new FakeHarness({ id: "fake" });
  harness.script(
    (req) =>
      fakeTurnResult(req, {
        stop: {
          kind: "infra",
          cause: "quota",
          details: "quota exceeded",
        },
      }),
    {
      when: whenTurn({ slug: "alpha", step: "implement" }),
      fallback: true,
    },
  );
  const runtime = await makeRuntime(repo, goal, { fake: harness });
  runtime.configs.run.onInfra = "stop";
  await writeTask(runtime, task("alpha", { scope: ["alpha.txt"] }));

  const result = await runDispatch(runtime, {
    iteration: 1,
    sleep: async () => {},
  });
  // The only implementer tier answered quota: the alias is unavailable, so
  // dispatch defers the task and names the dead alias instead of spending
  // a re-dispatch on it.
  expect(result.reason).toBe("infra");
  expect(causeText(result.cause)).toContain(
    'alias "implementer" has no live tier',
  );
  expect(causeText(result.cause)).toContain(
    `fake+${runtime.configs.run.aliases.implementer!.model} resets at`,
  );
  expect(harness.calls).toHaveLength(1);
  return { runtime };
}

async function defersQuotaStopPart2(
  scope: Awaited<ReturnType<typeof defersQuotaStopPart1>>,
): Promise<void> {
  const { runtime } = scope;
  const records = await runtime.store.listRecords();
  const implementRecords = records.filter(
    (r) => r.slug === "alpha" && r.step === "implement",
  );
  expect(implementRecords).toHaveLength(1);
  expect(implementRecords[0]!.stop).toEqual({
    kind: "infra",
    cause: "quota",
    details: "quota exceeded",
  });
  const state = derive(
    await runtime.store.listTasks(),
    records,
    runtime.configs.process.flows,
  );
  // A quota stop spends no turn, and the deferred task waits unscheduled.
  expect(state.tasks.alpha!.turns).toBe(0);
  expect(state.tasks.alpha!.status).toBe("ready");
  expect(state.tasks.alpha!.park).toBeUndefined();
}
