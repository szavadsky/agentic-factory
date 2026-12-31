import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import yaml from "yaml";
import { shellQuote } from "../../src/core/shell-quote.js";
import {
  FakeHarness,
  fakeTurnIdentity,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { derive } from "../../src/kernel/derive.js";
import { runDispatch } from "../../src/kernel/dispatch.js";
import { infraPath } from "../../src/kernel/infra.js";
import type { KernelRuntime, TaskFile } from "../../src/kernel/types.js";
import { noBound } from "../helpers/consult-bound.js";
import { driveAction } from "./drive-action.js";
import { causeText, task } from "./helpers.js";
import { promptWithFolder } from "./launch-folder-helpers.js";
import {
  cleanupProbe,
  type GateProbe,
  makeGateProbe,
  runs,
} from "./multirepo-landing-helpers.js";
import {
  cleanupFlowRepo,
  goalCheckout,
  makeRuntime,
  scriptStallLeave,
  setupFlowRepo,
  whenTurn,
  writeTask,
} from "./s2-helpers.js";
import { outcome } from "./test-env.js";

function greenGate(probe: GateProbe): string {
  return `echo run >> ${shellQuote(probe.count)}`;
}

/** Green on task branch; on merged tree (when `check-merge.txt` exists) red once then green. */
function flakyMergeGate(probe: GateProbe): string {
  return (
    `if [ -f check-merge.txt ]; then ` +
    `echo run >> ${shellQuote(probe.count)}; ` +
    `if [ -f ${shellQuote(probe.marker)} ]; then exit 0; ` +
    `else touch ${shellQuote(probe.marker)}; ` +
    `printf 'src/a.test.ts:\\n(fail) suite > flaky merge test\\n'; exit 1; fi; fi; exit 0`
  );
}

/** Green on task branch; always red on merged tree (when `check-merge.txt` exists). */
function alwaysRedMergeGate(probe: GateProbe): string {
  return (
    `if [ -f check-merge.txt ]; then ` +
    `echo run >> ${shellQuote(probe.count)}; ` +
    `printf 'src/a.test.ts:\\n(fail) suite > persistent merge failure\\n'; exit 1; fi; exit 0`
  );
}

/** Green on task branch; times out on merged tree (when `check-merge.txt` exists). */
function timeoutMergeGate(probe: GateProbe): string {
  return `if [ -f check-merge.txt ]; then echo run >> ${shellQuote(probe.count)}; sleep 10; fi; exit 0`;
}

/** Runs implement and review, then lands a concurrent commit so merge-checks must run. */
async function prepareMergeWithHeadMove(
  repo: ReturnType<typeof setupFlowRepo>["repo"],
  runtime: KernelRuntime,
  goal: string,
  file: TaskFile,
): Promise<void> {
  await driveAction(runtime, file, {
    kind: "step",
    slug: file.slug,
    step: "implement",
    round: 1,
  });
  await driveAction(runtime, file, {
    kind: "step",
    slug: file.slug,
    step: "review",
    round: 1,
  });
  const checkout = goalCheckout(repo, goal);
  fs.writeFileSync(path.join(checkout, "check-merge.txt"), "trigger\n", "utf8");
  repo.git(["add", "check-merge.txt"], { cwd: checkout });
  repo.git(["commit", "-m", "concurrent landing triggers merge gate"], {
    cwd: checkout,
  });
}

function scriptSimpleImplementAndApprove(harness: FakeHarness): void {
  harness.script(
    (req, ctx) => {
      fs.writeFileSync(path.join(req.cwd!, "feature.txt"), "feature\n", "utf8");
      ctx.writeOutcome(
        outcome({
          ending: { ending: "integrate" },
          summary: "implemented",
          changeSummary: "add feature.txt",
        }),
      );
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: "implement" }) },
  );
  harness.script(
    (req, ctx) => {
      ctx.writeOutcome(
        outcome({
          ending: { ending: "integrate" },
          summary: "approved",
          verdict: "approve",
          changeSummary: "add feature.txt",
        }),
      );
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: "review" }) },
  );
}

describe("normal-landing merge gate retry", () => {
  it("re-runs a red merge gate once on normal landing and lands with no settler turn when green", async () => {
    const green = makeGateProbe("factory-merge-retry-");
    const flaky = makeGateProbe("factory-merge-retry-");
    const { repo, goal } = setupFlowRepo({
      gates: [
        { id: "green", command: greenGate(green) },
        { id: "flaky", command: flakyMergeGate(flaky) },
      ],
    });
    try {
      const harness = new FakeHarness({ id: "fake" });
      scriptSimpleImplementAndApprove(harness);
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      const file = task("task", { scope: ["feature.txt"] });
      await writeTask(runtime, file);
      await prepareMergeWithHeadMove(repo, runtime, goal, file);

      const result = await runDispatch(runtime, { ...noBound, iteration: 1 });
      expect(result.reason).toBe("boundary");

      const records = await runtime.store.listRecords();
      const state = derive(
        await runtime.store.listTasks(),
        records,
        runtime.configs.process.flows,
      );
      expect(state.tasks.task!.status).toBe("merged");

      expect(
        records.filter((r) => r.step === "stopped-task-settler"),
      ).toHaveLength(0);
      expect(records.filter((r) => r.step === "infra")).toHaveLength(0);
      expect(
        records.filter((r) => r.slug === "task" && r.step === "implement"),
      ).toHaveLength(1);

      const mergeChecks = records.filter(
        (r) => r.slug === "task" && r.step === "merge-checks",
      );
      expect(mergeChecks).toHaveLength(1);
      expect(mergeChecks[0]!.ok).toBe(true);

      const flakes = records.filter(
        (r) => r.slug === "task" && r.step === "gate-flake",
      );
      expect(flakes).toHaveLength(1);
      expect(causeText(flakes[0]!.cause)).toContain("flaky");
      expect(causeText(flakes[0]!.cause)).toContain("flaky merge test");

      // Green ran once on branch checks and once on merge; flaky ran twice on merge.
      expect(runs(green)).toBe(2);
      expect(runs(flaky)).toBe(2);
    } finally {
      cleanupFlowRepo(repo);
      cleanupProbe(green);
      cleanupProbe(flaky);
    }
  });

  it("reaches normal adjudication when a merge gate stays red twice", async () => {
    const red = makeGateProbe("factory-merge-retry-");
    const { repo, goal } = setupFlowRepo({
      gates: [{ id: "unit", command: alwaysRedMergeGate(red) }],
    });
    try {
      const harness = new FakeHarness({ id: "fake" });
      let implementCalls = 0;
      harness.script(
        (req, ctx) => {
          implementCalls += 1;
          fs.writeFileSync(
            path.join(req.cwd!, "feature.txt"),
            `v${implementCalls}\n`,
            "utf8",
          );
          ctx.writeOutcome(
            outcome({
              ending: { ending: "integrate" },
              summary: `impl ${implementCalls}`,
              changeSummary: "update feature.txt",
            }),
          );
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "implement" }), fallback: true },
      );
      harness.script(
        (req, ctx) => {
          ctx.writeOutcome(
            outcome({
              ending: { ending: "integrate" },
              summary: "approved",
              verdict: "approve",
              changeSummary: "update feature.txt",
            }),
          );
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "review" }), fallback: true },
      );
      let decidePrompt = "";
      harness.script(
        (req, ctx) => {
          decidePrompt = promptWithFolder(req);
          ctx.writeOutcome(
            outcome({
              ending: { ending: "integrate" },
              summary: "merge gate stayed red",
              verdict: "reject",
            }),
          );
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "stopped-task-settler" }) },
      );
      harness.script(
        (req, ctx) => {
          ctx.writeOutcome(outcome({ summary: "steward found no repair" }));
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "steward" }) },
      );
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      scriptStallLeave(harness, ["task"], undefined, runtime);

      const file = task("task", { scope: ["feature.txt"] });
      await writeTask(runtime, file);
      await prepareMergeWithHeadMove(repo, runtime, goal, file);

      const result = await runDispatch(runtime, { ...noBound, iteration: 1 });
      expect(result.reason).toBe("boundary");

      const records = await runtime.store.listRecords();
      const state = derive(
        await runtime.store.listTasks(),
        records,
        runtime.configs.process.flows,
      );
      expect(state.tasks.task!.status).toBe("parked");
      expect(state.tasks.task!.cause?.kind).toBe("gates");

      // The merge attempt re-ran the red gate once on the same tree. The fix
      // turn then synced the head carrying the red condition onto the branch,
      // where its own checks spent three fix turns.
      expect(implementCalls).toBe(4);
      expect(
        records.filter((r) => r.slug === "task" && r.step === "gate-flake"),
      ).toHaveLength(0);
      const mergeChecks = records.filter(
        (r) => r.slug === "task" && r.step === "merge-checks",
      );
      expect(mergeChecks).toHaveLength(1);
      expect(mergeChecks.every((r) => r.ok === false)).toBe(true);
      // 2 merge-attempt runs + 6 fix-check runs + 1 goal-head run.
      expect(runs(red)).toBe(9);

      const settlerCalls = harness.calls.filter(
        (c) =>
          fakeTurnIdentity(c, "stopped-task-settler").step ===
          "stopped-task-settler",
      );
      expect(settlerCalls).toHaveLength(1);
      expect(decidePrompt).toContain("unit");
    } finally {
      cleanupFlowRepo(repo);
      cleanupProbe(red);
    }
  });

  it("routes a timed-out merge gate to infra-verdict, never to the red-gate retry", async () => {
    const timedOut = makeGateProbe("factory-merge-retry-");
    const { repo, goalDir, goal } = setupFlowRepo({
      gates: [
        {
          id: "hang",
          command: timeoutMergeGate(timedOut),
          timeoutSec: 0.2,
        },
      ],
    });
    try {
      const harness = new FakeHarness({ id: "fake" });
      scriptSimpleImplementAndApprove(harness);
      let infraPrompt = "";
      harness.script(
        (req, ctx) => {
          infraPrompt = promptWithFolder(req);
          fs.writeFileSync(
            infraPath(goalDir),
            yaml.stringify({
              gates: [],
              incident: { verdict: "infra", handling: "stop" },
            }),
            "utf8",
          );
          ctx.writeOutcome(outcome({ summary: "infra stop" }));
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "infra" }) },
      );

      const runtime = await makeRuntime(repo, goal, { fake: harness });
      runtime.sleep = async () => {};
      const file = task("task", { scope: ["feature.txt"] });
      await writeTask(runtime, file);
      await prepareMergeWithHeadMove(repo, runtime, goal, file);

      expect(
        (await runDispatch(runtime, { ...noBound, iteration: 1 })).reason,
      ).toBe("infra");
      expect(
        (await runDispatch(runtime, { ...noBound, iteration: 1 })).reason,
      ).toBe("infra");
      const result = await runDispatch(runtime, { ...noBound, iteration: 1 });
      expect(result.reason).toBe("infra");

      const records = await runtime.store.listRecords();
      expect(
        records.filter((r) => r.slug === "task" && r.step === "merge"),
      ).toHaveLength(0);
      expect(
        records.filter((r) => r.step === "stopped-task-settler"),
      ).toHaveLength(0);
      expect(records.filter((r) => r.step === "park")).toHaveLength(0);
      expect(
        records.filter((r) => r.slug === "task" && r.step === "implement"),
      ).toHaveLength(1);

      const mergeCheck = records.find(
        (r) => r.slug === "task" && r.step === "merge-checks",
      );
      expect(mergeCheck?.ok).toBe(false);
      expect(mergeCheck?.checks?.[0]?.details).toMatchObject({ kind: "infra" });

      const infraCalls = harness.calls.filter(
        (c) => fakeTurnIdentity(c).step === "infra",
      );
      expect(infraCalls).toHaveLength(1);
      expect(infraPrompt).toContain("merge-checks");
      expect(infraPrompt).toContain("(timed out, again when run alone");
      expect(infraPrompt).toContain("first run: timed out after 0.2s");
      // Three identical timeouts, each with one gate run and its run alone.
      expect(runs(timedOut)).toBe(6);
    } finally {
      cleanupFlowRepo(repo);
      cleanupProbe(timedOut);
    }
  });
});
