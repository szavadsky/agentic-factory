import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import yaml from "yaml";
import { recordedConcernId } from "../../src/core/concerns.js";
import {
  FakeHarness,
  fakeTurnIdentity,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { runDispatch } from "../../src/kernel/dispatch.js";
import { holdsDir, postSteer } from "../../src/kernel/mailbox.js";
import { scriptMeta } from "../../src/kernel/record.js";
import {
  separateHoldOpen,
  syncSeparateHolds,
} from "../../src/kernel/separate-hold.js";
import { renderTaskFile } from "../../src/kernel/tasks.js";
import { startTester } from "../../src/kernel/tester.js";
import type { KernelRuntime } from "../../src/kernel/types.js";
import { noBound } from "../helpers/consult-bound.js";
import { mergedStatuses, scriptTask } from "./concern-fixtures.js";
import { cause, task } from "./helpers.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  setupFlowRepo,
  whenTurn,
  writeTask,
} from "./s2-helpers.js";
import { writeHold, writePlan } from "./steer-holds-helpers.js";
import { outcome } from "./test-env.js";

const CONCERN = {
  kind: "risk" as const,
  calibration: "architect" as const,
  text: "the e2e suite fails on token refresh",
};
const CONCERN_ID = recordedConcernId(CONCERN);
const HOLD_FILE = `separate-${CONCERN_ID}.yaml`;

async function fixture(maxSeparateIterations?: number) {
  const { repo, goal } = setupFlowRepo({});
  const harness = new FakeHarness({ id: "fake" });
  const runtime = await makeRuntime(repo, goal, { fake: harness });
  runtime.configs.run.slowFastGate = {
    mode: "separate",
    slow: { prompt: "run the e2e suite" },
    ...(maxSeparateIterations ? { maxSeparateIterations } : {}),
  };
  writePlan(runtime);
  // The concern turn judges the open tester concern and forwards it.
  harness.script(
    (req, ctx) => {
      writeHold(runtime, CONCERN_ID, []);
      ctx.writeOutcome(outcome({ summary: "concern forwarded" }));
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: "pm" }), fallback: true },
  );
  const { store } = runtime;
  await store.appendRecord(scriptMeta(0, "slow-fast-mode"), {
    ok: true,
    slowFastMode: "separate",
  });
  await store.appendRecord(scriptMeta(0, "tester"), {
    ok: false,
    outcome: {
      status: "done",
      summary: "slow tier red",
      concerns: [CONCERN],
      forward: [],
    },
  });
  return { repo, runtime, harness };
}

function holdFile(runtime: KernelRuntime): string {
  return path.join(holdsDir(runtime.store), HOLD_FILE);
}

function readHold(runtime: KernelRuntime): {
  slugs: string[];
  goal: boolean;
  openedIteration: number;
} {
  return yaml.parse(fs.readFileSync(holdFile(runtime), "utf8"));
}

async function resolveConcern(runtime: KernelRuntime): Promise<void> {
  await runtime.store.appendRecord(scriptMeta(1, "plancheck"), {
    ok: true,
    outcome: outcome({
      planCheck: {
        verdict: "progress",
        evidence: [],
        followUps: [],
        concerns: [{ id: CONCERN_ID, action: "resolve", reason: "fixed" }],
      },
    }),
  });
}

const feature = (slug: string) =>
  task(slug, { body: `Do ${slug}.\nDone when: ${slug} works.` });

describe("separate hold on a tester concern", () => {
  it("holds features, dispatches the fix, and holds a feature added mid-hold", async () => {
    const { repo, runtime, harness } = await fixture();
    try {
      await writeTask(runtime, feature("feat-a"));
      await writeTask(
        runtime,
        task("fix-a", {
          fixes: [CONCERN_ID],
          body: "Fix it.\nDone when: fix-a works.",
        }),
      );
      scriptTask(harness, "fix-a");
      // A steer adds a feature while the hold is in force.
      await postSteer(runtime.store, "s1", "Add feat-b.");
      harness.script(
        (req, ctx) => {
          fs.writeFileSync(
            path.join(runtime.store.tasks.dir, "feat-b.md"),
            renderTaskFile({ ...feature("feat-b"), source: "steer: s1" }),
          );
          writeHold(runtime, "s1", []);
          ctx.writeOutcome(
            outcome({
              summary: "wrote feat-b for s1",
              steerRoutes: [{ steer: "s1", route: "task", answer: "filed" }],
            }),
          );
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "pm" }) },
      );
      const dispatched = await runDispatch(runtime, {
        ...noBound,
        iteration: 1,
      });

      expect(await mergedStatuses(runtime)).toEqual([
        "feat-a:ready",
        "feat-b:ready",
        "fix-a:merged",
      ]);
      // Every held task ends the iteration at the boundary, caused by the concern.
      expect(dispatched.reason).toBe("boundary");
      expect(dispatched.allReadyHeld).toBe(true);
      expect(dispatched.cause).toEqual(
        cause(`steer: concern ${CONCERN_ID} holds feat-a, feat-b`),
      );
      expect(readHold(runtime)).toMatchObject({
        slugs: ["feat-a", "feat-b"],
        goal: false,
      });
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);

  it("holds a task that fixes a different concern, so only the named fix dispatches", async () => {
    const { repo, runtime, harness } = await fixture();
    try {
      await writeTask(runtime, feature("feat-a"));
      await writeTask(
        runtime,
        task("fix-a", {
          fixes: [CONCERN_ID],
          body: "Fix it.\nDone when: fix-a works.",
        }),
      );
      const otherConcernId = recordedConcernId({
        kind: "risk" as const,
        text: "a different e2e failure",
      });
      await writeTask(
        runtime,
        task("fix-b", {
          fixes: [otherConcernId],
          body: "Fix it.\nDone when: fix-b works.",
        }),
      );
      scriptTask(harness, "fix-a");
      scriptTask(harness, "fix-b");
      const dispatched = await runDispatch(runtime, {
        ...noBound,
        iteration: 1,
      });

      expect(await mergedStatuses(runtime)).toEqual([
        "feat-a:ready",
        "fix-a:merged",
        "fix-b:ready",
      ]);
      expect(dispatched.reason).toBe("boundary");
      expect(dispatched.allReadyHeld).toBe(true);
      expect(dispatched.cause).toEqual(
        cause(`steer: concern ${CONCERN_ID} holds feat-a, fix-b`),
      );
      expect(readHold(runtime).slugs).toEqual(["feat-a", "fix-b"]);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);

  it("releases and removes the hold file once the concern resolves", async () => {
    const { repo, runtime, harness } = await fixture();
    try {
      await writeTask(runtime, feature("feat-a"));
      await runDispatch(runtime, { ...noBound, iteration: 1 });
      expect(fs.existsSync(holdFile(runtime))).toBe(true);
      expect(await mergedStatuses(runtime)).toEqual(["feat-a:ready"]);

      await resolveConcern(runtime);
      scriptTask(harness, "feat-a");
      const dispatched = await runDispatch(runtime, {
        ...noBound,
        iteration: 2,
      });

      expect(fs.existsSync(holdFile(runtime))).toBe(false);
      expect(dispatched.allReadyHeld).toBe(false);
      expect(await mergedStatuses(runtime)).toEqual(["feat-a:merged"]);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);

  it("ends an iteration whose only ready work is held at the boundary with the concern as cause", async () => {
    const { repo, runtime } = await fixture();
    try {
      await writeTask(runtime, feature("feat-a"));
      const dispatched = await runDispatch(runtime, {
        ...noBound,
        iteration: 1,
      });

      expect(dispatched.reason).toBe("boundary");
      expect(dispatched.allReadyHeld).toBe(true);
      expect(dispatched.cause).toEqual(
        cause(`steer: concern ${CONCERN_ID} holds feat-a`),
      );
      expect(await mergedStatuses(runtime)).toEqual(["feat-a:ready"]);
      expect(readHold(runtime).slugs).toEqual(["feat-a"]);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);

  it("opens the hold after a task has merged and leaves that task out of it", async () => {
    const { repo, goal } = setupFlowRepo({});
    const harness = new FakeHarness({ id: "fake" });
    const runtime = await makeRuntime(repo, goal, { fake: harness });
    runtime.configs.run.slowFastGate = {
      mode: "separate",
      slow: { prompt: "run the e2e suite" },
    };
    writePlan(runtime);
    harness.script(
      (req, ctx) => {
        writeHold(runtime, CONCERN_ID, []);
        ctx.writeOutcome(outcome({ summary: "concern forwarded" }));
        return fakeTurnResult(req);
      },
      { when: whenTurn({ step: "pm" }), fallback: true },
    );
    const { store } = runtime;
    await store.appendRecord(scriptMeta(0, "slow-fast-mode"), {
      ok: true,
      slowFastMode: "separate",
    });
    try {
      await writeTask(runtime, feature("feat-done"));
      scriptTask(harness, "feat-done");
      await runDispatch(runtime, { ...noBound, iteration: 1 });

      expect(await mergedStatuses(runtime)).toEqual(["feat-done:merged"]);
      expect(fs.existsSync(holdFile(runtime))).toBe(false);

      // The tester's concern lands once the first iteration is over.
      await store.appendRecord(scriptMeta(1, "tester"), {
        ok: false,
        outcome: {
          status: "done",
          summary: "slow tier red",
          concerns: [CONCERN],
          forward: [],
        },
      });
      await writeTask(runtime, feature("feat-next"));
      const dispatched = await runDispatch(runtime, {
        ...noBound,
        iteration: 2,
      });

      expect(dispatched.reason).toBe("boundary");
      expect(dispatched.allReadyHeld).toBe(true);
      expect(readHold(runtime)).toMatchObject({
        slugs: ["feat-next"],
        goal: false,
        openedIteration: 2,
      });
      expect(await mergedStatuses(runtime)).toEqual([
        "feat-done:merged",
        "feat-next:ready",
      ]);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);

  it("lifts the hold at the cap and raises an architect concern once", async () => {
    const { repo, runtime, harness } = await fixture(2);
    try {
      await writeTask(runtime, feature("feat-a"));
      await runDispatch(runtime, { ...noBound, iteration: 1 });
      expect(readHold(runtime).openedIteration).toBe(1);

      // Iteration 2 is the cap's last held iteration.
      await runDispatch(runtime, { ...noBound, iteration: 2 });
      expect(fs.existsSync(holdFile(runtime))).toBe(true);
      expect(await mergedStatuses(runtime)).toEqual(["feat-a:ready"]);

      scriptTask(harness, "feat-a");
      const dispatched = await runDispatch(runtime, {
        ...noBound,
        iteration: 3,
      });

      expect(fs.existsSync(holdFile(runtime))).toBe(false);
      expect(dispatched.allReadyHeld).toBe(false);
      expect(await mergedStatuses(runtime)).toEqual(["feat-a:merged"]);
      const raised = (await runtime.store.listRecords()).filter(
        (record) => record.step === "separate-cap",
      );
      expect(raised).toHaveLength(1);
      expect(raised[0]?.outcome?.concerns).toMatchObject([
        { calibration: "architect", evidence: CONCERN_ID },
      ]);
      // A later pass does not hold the concern again.
      await writeTask(runtime, feature("feat-c"));
      expect(
        await syncSeparateHolds(runtime, {
          iteration: 4,
          tasks: await runtime.store.listTasks(),
          records: await runtime.store.listRecords(),
        }),
      ).toBe(false);
      expect(fs.existsSync(holdFile(runtime))).toBe(false);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);

  it("applies the default cap of three iterations", async () => {
    // maxSeparateIterations is left unset, so the default cap applies.
    const { repo, runtime, harness } = await fixture();
    try {
      await writeTask(runtime, feature("feat-a"));
      await runDispatch(runtime, { ...noBound, iteration: 1 });
      expect(readHold(runtime).openedIteration).toBe(1);

      // Iteration 3 is the default cap's last held iteration.
      await runDispatch(runtime, { ...noBound, iteration: 2 });
      expect(fs.existsSync(holdFile(runtime))).toBe(true);
      expect(await mergedStatuses(runtime)).toEqual(["feat-a:ready"]);

      await runDispatch(runtime, { ...noBound, iteration: 3 });
      expect(fs.existsSync(holdFile(runtime))).toBe(true);
      expect(await mergedStatuses(runtime)).toEqual(["feat-a:ready"]);

      scriptTask(harness, "feat-a");
      const dispatched = await runDispatch(runtime, {
        ...noBound,
        iteration: 4,
      });

      expect(fs.existsSync(holdFile(runtime))).toBe(false);
      expect(dispatched.allReadyHeld).toBe(false);
      expect(await mergedStatuses(runtime)).toEqual(["feat-a:merged"]);
      const raised = (await runtime.store.listRecords()).filter(
        (record) => record.step === "separate-cap",
      );
      expect(raised).toHaveLength(1);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);

  it("starts no tester while the hold is open, and one once it is released", async () => {
    const { repo, runtime, harness } = await fixture();
    try {
      expect(await separateHoldOpen(runtime, "separate")).toBe(true);
      expect(await startTester(runtime, "separate")).toBeUndefined();
      expect(
        harness.calls.filter(
          (call) => fakeTurnIdentity(call).step === "tester",
        ),
      ).toHaveLength(0);

      await resolveConcern(runtime);
      expect(await separateHoldOpen(runtime, "separate")).toBe(false);
      const tester = await startTester(runtime, "separate");
      expect(tester).toBeDefined();
      await tester?.stop();
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);
});
