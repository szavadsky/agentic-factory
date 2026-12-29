import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { runBoundary } from "../../src/kernel/boundary.js";
import { formatCause } from "../../src/kernel/cause.js";
import { runDispatch } from "../../src/kernel/dispatch.js";
import { noBound } from "../helpers/consult-bound.js";
import {
  flakeRedDispatch,
  flakeRedTimes,
  freshCounter,
  implementThenLand,
  mergeFixThenLand,
  mergeOnlyGate,
  rmCounter,
  scriptContinueBoundary,
  scriptImplementApprove,
  stateOf,
  writePlan,
} from "./continuation-helpers.js";
import { workCalls } from "./fake-defaults.js";
import { causeText, task } from "./helpers.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  scriptSettler,
  scriptStallJudgedNothing,
  scriptStallLeave,
  setupFlowRepo,
  writeTask,
} from "./s2-helpers.js";
import { runDispatchScenario } from "./scenario-helpers.js";
import { outcome } from "./test-env.js";

describe("kept-land", () => {
  registerKeptLandPart1();
  registerKeptLandPart2();
  registerKeptLandPart3();
  registerKeptLandPart4();
});

async function skipsBaseAnotherTaskContinuesPart1(
  repo: ReturnType<typeof setupFlowRepo>["repo"],
  goal: string,
) {
  const harness = new FakeHarness({ id: "fake" });
  scriptImplementApprove(harness, "alpha.txt", "alpha\n");
  harness.script((req, ctx) => {
    ctx.writeOutcome(
      outcome({
        ending: { ending: "integrate" },
        summary: "nothing to fix",
        changeSummary: "no fix needed",
      }),
    );
    return fakeTurnResult(req);
  });
  scriptSettler(harness, {
    summary: "the merged gate is red; a continuation carries this branch",
    verdict: "reject",
  });
  const runtime = await makeRuntime(repo, goal, { fake: harness });
  scriptStallLeave(harness, ["kept-base"], undefined, runtime);
  const file = task("kept-base", { scope: ["alpha.txt"] });
  await writeTask(runtime, file);
  await writeTask(
    runtime,
    task("kept-next", {
      base: "kept-base",
      deps: ["kept-base"],
      scope: ["beta.txt"],
    }),
  );
  writePlan(runtime, ["kept-base", "kept-next"]);
  await implementThenLand(runtime, file, ["implement", "review"], repo);
  await mergeFixThenLand(runtime, file, repo);

  expect(
    (await runDispatch(runtime, { ...noBound, iteration: 1 })).reason,
  ).toBe("boundary");
  expect((await stateOf(runtime)).tasks["kept-base"]!.status).toBe("parked");
  expect((await stateOf(runtime)).tasks["kept-next"]!.status).toBe("pending");

  scriptContinueBoundary(harness, runtime);
  const boundary = await runBoundary(runtime, { relaunch: false });
  expect(boundary.decision).toBe("continue");
  expect((await stateOf(runtime)).tasks["kept-base"]!.status).toBe("parked");

  const records = await runtime.store.listRecords();
  expect(
    records.filter(
      (r) => r.slug === "kept-base" && r.step === "merge" && r.iteration === 2,
    ),
  ).toHaveLength(0);

  return { harness };
}

async function skipsBaseAnotherTaskContinuesPart2(
  scope: Awaited<ReturnType<typeof skipsBaseAnotherTaskContinuesPart1>>,
) {
  const { harness } = scope;
  expect(workCalls(harness)).toHaveLength(7);
}

async function landsWhenWaveEndReRunFlipsRedGatePart1(
  repo: ReturnType<typeof setupFlowRepo>["repo"],
  goal: string,
) {
  const harness = new FakeHarness({ id: "fake" });
  scriptImplementApprove(harness, "feature.txt", "feature\n");
  harness.script((req, ctx) => {
    ctx.writeOutcome(
      outcome({
        ending: { ending: "integrate" },
        summary: "nothing to fix",
        changeSummary: "no fix needed",
      }),
    );
    return fakeTurnResult(req);
  });
  scriptSettler(harness, {
    summary: "the merged gate is red; the wave-end re-run owns the verdict",
    verdict: "reject",
  });
  const runtime = await makeRuntime(repo, goal, { fake: harness });
  scriptStallLeave(harness, ["kept-flip"], undefined, runtime);
  const file = task("kept-flip", { scope: ["feature.txt"] });
  await writeTask(runtime, file);
  writePlan(runtime, ["kept-flip"]);
  await implementThenLand(runtime, file, ["implement", "review"], repo);
  await mergeFixThenLand(runtime, file, repo);

  expect(
    (await runDispatch(runtime, { ...noBound, iteration: 1 })).reason,
  ).toBe("boundary");
  // The wave end re-runs the merge gates: the flake's third run is green and
  // the kept branch lands without waiting for the boundary.
  expect((await stateOf(runtime)).tasks["kept-flip"]!.status).toBe("merged");
  expect(workCalls(harness)).toHaveLength(5);

  const records = await runtime.store.listRecords();
  const kept = records.filter(
    (r) => r.slug === "kept-flip" && r.step === "kept-land",
  );
  expect(kept).toHaveLength(1);
  expect(kept[0]!.iteration).toBe(1);
  expect(kept[0]!.ok).toBe(true);
  const flakes = records.filter(
    (r) => r.slug === "kept-flip" && r.step === "gate-flake",
  );
  expect(flakes).toHaveLength(1);
  expect(flakes[0]!.ok).toBe(true);
  expect(causeText(flakes[0]!.cause)).toContain("unit");
  expect(
    records.filter((r) => r.slug === "kept-flip" && r.actor === "agent"),
  ).toHaveLength(4);
}

async function landsWhenWaveEndReRunFlipsRedGatePart2(
  repo: ReturnType<typeof setupFlowRepo>["repo"],
) {
  expect(repo.git(["show", "factory/demo:feature.txt"]).stdout.trim()).toBe(
    "feature",
  );
}

async function landsJustImplementBranchGreenPart1(
  repo: ReturnType<typeof setupFlowRepo>["repo"],
  goal: string,
) {
  const harness = new FakeHarness({ id: "fake" });
  harness.script((req, ctx) => {
    fs.writeFileSync(path.join(req.cwd!, "feature.txt"), "feature\n", "utf8");
    ctx.writeOutcome(
      outcome({
        ending: { ending: "integrate" },
        summary: "implemented",
        changeSummary: "add feature.txt",
      }),
    );
    return fakeTurnResult(req);
  });
  harness.script((req, ctx) => {
    ctx.writeOutcome(
      outcome({
        ending: { ending: "integrate" },
        summary: "nothing to fix",
        changeSummary: "no fix needed",
      }),
    );
    return fakeTurnResult(req);
  });
  scriptSettler(harness, {
    summary: "the merged gate is red; keep the branch for the wave end",
    verdict: "reject",
  });
  const runtime = await makeRuntime(repo, goal, { fake: harness });
  scriptStallLeave(harness, ["kept-simple"], undefined, runtime);
  const file = task("kept-simple", {
    flow: "just-implement",
    scope: ["feature.txt"],
  });
  await writeTask(runtime, file);
  writePlan(runtime, ["kept-simple"]);
  await implementThenLand(runtime, file, ["implement"], repo);
  await mergeFixThenLand(runtime, file, repo);

  expect(
    (await runDispatch(runtime, { ...noBound, iteration: 1 })).reason,
  ).toBe("boundary");
  // A review-less flow's green branch checks still qualify: the wave end lands
  // it without waiting for the boundary.
  expect((await stateOf(runtime)).tasks["kept-simple"]!.status).toBe("merged");

  const records = await runtime.store.listRecords();
  const kept = records.filter(
    (r) => r.slug === "kept-simple" && r.step === "kept-land",
  );
  expect(kept).toHaveLength(1);
  expect(kept[0]!.iteration).toBe(1);
  expect(kept[0]!.ok).toBe(true);
  expect(workCalls(harness)).toHaveLength(4);
}

async function landsJustImplementBranchGreenPart2(
  repo: ReturnType<typeof setupFlowRepo>["repo"],
) {
  expect(repo.git(["show", "factory/demo:feature.txt"]).stdout.trim()).toBe(
    "feature",
  );
}

/**
 * The gate fix is spent, so the wave-end steward owns the red merged result;
 * the turn leaves it untouched and holds with a pointer.
 */
function scriptStewardNoRepair(harness: FakeHarness): void {
  harness.script((req, ctx) => {
    ctx.writeOutcome(outcome({ summary: "steward found no repair" }));
    return fakeTurnResult(req);
  });
}

/** A fix turn that commits a later change, and the settler's park for it. */
function scriptVoidedApprove(harness: FakeHarness): void {
  harness.script((req, ctx) => {
    fs.writeFileSync(path.join(req.cwd!, "fix.txt"), "fix\n", "utf8");
    ctx.writeOutcome(
      outcome({
        ending: { ending: "integrate" },
        summary: "gate fix attempt",
        changeSummary: "add fix.txt",
      }),
    );
    return fakeTurnResult(req);
  });
  scriptSettler(harness, {
    summary: "the fix commit voided the approve; the branch stays parked",
    verdict: "reject",
  });
  scriptStewardNoRepair(harness);
}

function registerKeptLandPart1(): void {
  it("never lands when a later commit voids the approve", async () => {
    const counter = freshCounter();
    const { repo, goal } = setupFlowRepo({
      gates: [
        {
          id: "unit",
          command: mergeOnlyGate("kept-void", flakeRedDispatch(counter)),
        },
      ],
    });
    try {
      const harness = new FakeHarness({ id: "fake" });
      scriptImplementApprove(harness, "feature.txt", "feature\n");
      scriptVoidedApprove(harness);
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      scriptStallLeave(harness, ["kept-void"], undefined, runtime);
      scriptStallJudgedNothing(harness);
      const file = task("kept-void", { scope: ["feature.txt"] });
      await writeTask(runtime, file);
      writePlan(runtime, ["kept-void"]);
      await implementThenLand(runtime, file, ["implement", "review"], repo);
      await mergeFixThenLand(runtime, file, repo);

      expect(
        (await runDispatch(runtime, { ...noBound, iteration: 1 })).reason,
      ).toBe("boundary");
      const parked = (await stateOf(runtime)).tasks["kept-void"]!;
      expect(parked.status).toBe("parked");
      expect(parked.cause?.kind).toBe("gates");
      expect(formatCause(parked.cause!)).toContain("unit");

      scriptContinueBoundary(harness, runtime);
      const boundary = await runBoundary(runtime, { relaunch: false });
      expect(boundary.decision).toBe("continue");
      // The gate is green now, but the fix commit voided the approve.
      expect((await stateOf(runtime)).tasks["kept-void"]!.status).toBe(
        "parked",
      );

      const records = await runtime.store.listRecords();
      expect(
        records.filter(
          (r) =>
            r.slug === "kept-void" && r.step === "merge" && r.iteration === 2,
        ),
      ).toHaveLength(0);
      expect(workCalls(harness)).toHaveLength(9);
    } finally {
      rmCounter(counter);
      cleanupFlowRepo(repo);
    }
  });
}

function registerKeptLandPart2(): void {
  it("lands a just-implement branch on green checks", async () => {
    const counter = freshCounter();
    const { repo, goal } = setupFlowRepo({
      gates: [
        {
          id: "unit",
          command: mergeOnlyGate("kept-simple", flakeRedDispatch(counter)),
        },
      ],
    });
    try {
      await landsJustImplementBranchGreenPart1(repo, goal);
      await landsJustImplementBranchGreenPart2(repo);
    } finally {
      rmCounter(counter);
      cleanupFlowRepo(repo);
    }
  });

  it("skips a base another task continues", async () => {
    const counter = freshCounter();
    const { repo, goal } = setupFlowRepo({
      gates: [
        {
          id: "unit",
          command: mergeOnlyGate("kept-base", flakeRedDispatch(counter)),
        },
      ],
    });
    try {
      const scope1 = await skipsBaseAnotherTaskContinuesPart1(repo, goal);
      await skipsBaseAnotherTaskContinuesPart2(scope1);
    } finally {
      rmCounter(counter);
      cleanupFlowRepo(repo);
    }
  });
}

function registerKeptLandPart3(): void {
  it("lands when the wave-end re-run flips a red gate to green", async () => {
    const counter = freshCounter();
    const { repo, goal } = setupFlowRepo({
      gates: [
        {
          id: "unit",
          command: mergeOnlyGate("kept-flip", flakeRedTimes(counter, 5)),
        },
      ],
    });
    try {
      await landsWhenWaveEndReRunFlipsRedGatePart1(repo, goal);
      await landsWhenWaveEndReRunFlipsRedGatePart2(repo);
    } finally {
      rmCounter(counter);
      cleanupFlowRepo(repo);
    }
  });
}

function registerKeptLandPart4(): void {
  it("skips merge gates on a branch tree the task checks already judged", async () => {
    const counter = freshCounter();
    try {
      await runDispatchScenario({
        repo: {
          gates: [
            {
              id: "unit",
              command: mergeOnlyGate("kept-skip", flakeRedDispatch(counter)),
            },
          ],
        },
        tasks: [task("kept-skip", { scope: ["feature.txt"] })],
        script: (harness, ctx) => {
          scriptImplementApprove(harness, "feature.txt", "feature\n");
          // Consumed only if a merge gate ran and reddened: that path must fail.
          harness.script((req, ctx) => {
            ctx.writeOutcome(outcome({ summary: "nothing to fix" }));
            return fakeTurnResult(req);
          });
          scriptStallLeave(
            harness,
            ["kept-skip"],
            undefined,
            () => ctx.runtime,
          );
        },
        prime: (runtime) => writePlan(runtime, ["kept-skip"]),
        assert: ({ dispatch, harness, records, state }) => {
          expect(dispatch.reason).toBe("boundary");
          // The head never moved: the squash lands the tree the checks judged.
          expect(state.tasks["kept-skip"]!.status).toBe("merged");

          expect(
            records.filter(
              (r) => r.slug === "kept-skip" && r.step === "merge-checks",
            ),
          ).toHaveLength(0);
          expect(fs.existsSync(counter)).toBe(false);
          const merge = records.find(
            (r) =>
              r.slug === "kept-skip" && r.step === "merge" && r.ok === true,
          );
          expect(merge).toBeDefined();
          expect(causeText(merge!.cause)).toContain("skipped merge-checks");
          expect(merge!.checks).toHaveLength(1);
          expect(merge!.checks![0]!.ok).toBe(true);
          expect(workCalls(harness)).toHaveLength(3);
        },
      });
    } finally {
      rmCounter(counter);
    }
  });
}
