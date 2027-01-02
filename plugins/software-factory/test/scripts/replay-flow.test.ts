/** The engine under comparison, driven through the replay oracle. */
import { describe, expect, it } from "bun:test";
import { replayHistory } from "../../scripts/replay-oracle-core.js";
import { attributeDifferences } from "../../scripts/replay-routing.js";
import { compareTaskFlow } from "../../scripts/replay-task-flow.js";
import { next } from "../../src/kernel/next.js";
import type { FlowDefinition, StepRecord } from "../../src/kernel/types.js";
import type { ReplayDifference } from "../../scripts/replay-oracle-types.js";
import { rec, script, task } from "../kernel/helpers.js";

const FLOW: FlowDefinition = {
  steps: [
    { id: "draft" },
    { id: "edit", changes: { max: 0 } },
    { id: "judge", review: true, changes: { max: 1, to: "edit" } },
  ],
  on: {
    red: { id: "edit", changes: { max: 0 } },
    stuck: { id: "arbiter", review: true },
    conflict: { id: "reconcile" },
  },
};

const done = {
  forward: [],
  concerns: [],
  status: "done" as const,
  summary: "delivered",
};
const approve = { ...done, verdict: "approve" as const };
const changes = { ...done, verdict: "changes" as const };

const turn = (seq: number, step: string, patch: Partial<StepRecord> = {}) =>
  rec(seq, { step, outcome: done, tree: `t${seq}`, ...patch });
const green = (seq: number) =>
  script(seq, { step: "checks", ok: true, tree: `t${seq - 1}` });
const red = (seq: number, tree = `t${seq - 1}`) =>
  script(seq, {
    step: "checks",
    tree,
    ok: false,
    cause: { kind: "gates", detail: "unit" },
    checks: [
      {
        name: "unit",
        fingerprint: "unit",
        ok: false,
        summary: "failed",
        output: "failed",
      },
    ],
  });

/** Replays both reducers over every prefix, and the restart of each. */
function replay(records: StepRecord[], flow: FlowDefinition = FLOW) {
  const tasks = [task("a", { flow: "custom" })];
  const flows = { custom: flow };
  const result = replayHistory(tasks, records, { flows });
  expect(result.restartDiffs).toEqual([]);
  const state = compareTaskFlow(
    tasks,
    JSON.parse(JSON.stringify(records)),
    flows,
  );
  const actions = next(
    state,
    { flows, iterations: 1, planCheckRounds: 0 },
    new Set(),
  ).filter((action) => "slug" in action && action.slug === "a");
  return {
    task: state.tasks.a!,
    actions,
    diffs: result.comparisonDiffs,
    intents: [
      ...new Set(result.comparisonDiffs.flatMap((d) => d.intentSlugs ?? [])),
    ].sort(),
    unexplained: result.comparisonDiffs.filter((d) => !d.intentSlugs),
  };
}

describe("rules kept from today's reducer show no difference", () => {
  it("reviews, sends back, accepts a reply without edits and lands", () => {
    const seen = replay([
      turn(1, "draft"),
      turn(2, "edit"),
      green(3),
      turn(4, "judge", { outcome: changes, tree: "t2" }),
      turn(5, "edit", {
        round: 2,
        tree: "t2",
        outcome: {
          ...done,
          replies: [{ finding: 1, reply: "already covered" }],
        },
      }),
      script(6, { step: "checks", ok: true, tree: "t2" }),
      turn(7, "judge", { round: 2, tree: "t2", outcome: approve }),
      script(8, { step: "merge", ok: true }),
    ]);
    expect(seen.diffs).toEqual([]);
    expect(seen.task.phase).toBe("done");
  });

  it("never lands a tree a reviewer edited without verification", () => {
    const seen = replay([
      turn(1, "draft"),
      turn(2, "edit"),
      green(3),
      turn(4, "judge", { outcome: approve, tree: "edited" }),
    ]);
    expect(seen.diffs).toEqual([]);
    expect(seen.task.pendingSignal?.kind).toBe("verdict-edit");
  });

  it("reminds once after a turn without commits, then signals", () => {
    const idle = (seq: number) =>
      turn(seq, "draft", { tree: "base", base: "c0", commit: "c0" });
    const first = replay([idle(1)]);
    const second = replay([idle(1), idle(2)]);
    expect([...first.diffs, ...second.diffs]).toEqual([]);
    expect(first.task.pendingSignal).toBeUndefined();
    expect(second.task.pendingSignal?.kind).toBe("empty-diff");
  });

  it("gives a conflicted landing one resolve turn, then the stuck step", () => {
    const conflict = (seq: number) =>
      script(seq, {
        step: "merge",
        ok: false,
        cause: { kind: "conflict", detail: "both changed" },
      });
    const landed = [
      turn(1, "draft"),
      turn(2, "edit"),
      green(3),
      turn(4, "judge", { outcome: approve, tree: "t2" }),
      conflict(5),
    ];
    const resolving = replay(landed);
    const again = replay([
      ...landed,
      turn(6, "reconcile"),
      green(7),
      conflict(8),
    ]);
    expect([...resolving.diffs, ...again.diffs]).toEqual([]);
    expect(resolving.task.phase).toBe("reconcile");
    expect(again.task.pendingSignal?.kind).toBe("conflict");
  });

  it("counts glitches, failures and a repeated crash apart", () => {
    const crash = (seq: number) =>
      rec(seq, {
        step: "draft",
        stop: { kind: "infra", cause: "crash" },
      });
    const seen = replay([
      rec(1, { step: "draft", launchKind: "glitch" }),
      rec(2, { step: "draft", launchKind: "failure" }),
      crash(3),
      crash(4),
    ]);
    expect(seen.diffs).toEqual([]);
    expect(seen.task.launches.draft).toMatchObject({
      glitches: 1,
      failures: 1,
      changeRequests: 0,
    });
    expect(seen.task.pendingSignal?.kind).toBe("infra");
  });

  it("replays only the upstream of a DAG change request", () => {
    const dag: FlowDefinition = {
      dag: true,
      steps: [
        { id: "code", after: [] },
        { id: "docs", after: [] },
        {
          id: "judge",
          review: true,
          after: ["code"],
          changes: { max: 2, to: "code" },
        },
      ],
    };
    const seen = replay(
      [
        turn(1, "code"),
        turn(2, "docs"),
        green(3),
        turn(4, "judge", { outcome: changes, tree: "t2" }),
        turn(5, "code", { round: 2 }),
        green(6),
      ],
      dag,
    );
    expect(seen.diffs).toEqual([]);
    expect(seen.task.phase).toBe("judge");
  });

  it("ends a spike that wrote code with its report, not a merge", () => {
    const seen = replayHistory(
      [task("a", { kind: "spike", flow: "custom" })],
      [
        turn(1, "draft"),
        turn(2, "edit"),
        green(3),
        turn(4, "judge", { outcome: approve, tree: "t2" }),
      ],
      { flows: { custom: FLOW } },
    );
    expect(seen.comparisonDiffs).toEqual([]);
    expect(seen.snapshots.at(-1)!.tasks.a!.position.phase).toBe("finish");
  });
});

describe("intended departures are named", () => {
  it("repairs a red gate at once and bounds a step repairing its own tree", () => {
    const once = [turn(1, "edit"), red(2)];
    const repairing = replay(once);
    expect(repairing.task.phase).toBe("edit");
    expect(repairing.intents).toEqual([
      "CiCdFailureAdjudication",
      "PreTurnBranchSync",
    ]);
    // A new tree never resets the bound, so a repair that keeps editing cannot loop.
    const spent = replay([...once, turn(3, "edit"), red(4)]);
    expect(spent.task.phase).toBe("arbiter");
    expect([...repairing.unexplained, ...spent.unexplained]).toEqual([]);
  });

  it("keeps a red gate owed through an approval", () => {
    const seen = replay([
      turn(1, "edit"),
      red(2),
      turn(3, "judge", { outcome: approve, tree: "t1" }),
    ]);
    expect(seen.task.gateFix).toBe(true);
    expect(seen.task.phase).toBe("edit");
    expect(seen.unexplained).toEqual([]);
  });

  it("does not let an unadjudicated settler approval clear a red gate", () => {
    const seen = replay([
      turn(1, "edit"),
      red(2),
      turn(3, "edit"),
      red(4),
      turn(5, "arbiter", {
        signalKind: "gates",
        outcome: approve,
        tree: "t3",
      }),
    ]);
    expect(seen.task.phase).toBe("edit");
    expect(seen.task.gateFix).toBe(true);
    expect(seen.intents).toContain("CiCdFailureAdjudication");
    expect(seen.unexplained).toEqual([]);
  });

  it("holds the task, without parking it, when the stuck step cannot decide", () => {
    const seen = replay([
      turn(1, "edit"),
      red(2),
      turn(3, "edit"),
      red(4),
      turn(5, "arbiter", { signalKind: "gates", outcome: undefined }),
    ]);
    expect(seen.task.cause?.kind).toBe("held");
    expect(seen.task.park).toBeUndefined();
    expect(seen.actions).toEqual([]);
    expect(seen.intents).toContain("OneFlowEngine");
    expect(seen.unexplained).toEqual([]);
  });

  it("lets the reviewer answer a blocked ending before the task parks", () => {
    const blocked = turn(1, "draft", {
      outcome: { ...done, status: "blocked", summary: "needs access" },
    });
    const waiting = replay([blocked]);
    const agreed = replay([
      blocked,
      turn(2, "judge", { outcome: approve, tree: "t1" }),
    ]);
    const disputed = replay([
      blocked,
      turn(2, "judge", { outcome: changes, tree: "t1" }),
    ]);
    expect(waiting.task.phase).toBe("judge");
    expect(waiting.intents).toEqual(["TaskFlowEndings"]);
    expect(agreed.task.park?.kind).toBe("blocked");
    expect(disputed.task.phase).toBe("edit");
    expect(disputed.task.launches.judge?.changeRequests).toBe(1);
    expect(
      [waiting, agreed, disputed].flatMap((seen) => seen.unexplained),
    ).toEqual([]);
  });

  it("spends nothing of a listed stuck step on a stray settler record", () => {
    const flow: FlowDefinition = {
      steps: [{ id: "draft" }, { id: "judge", review: true }],
      on: { stuck: { id: "judge", review: true } },
    };
    const seen = replay(
      [
        turn(1, "draft"),
        turn(2, "judge", {
          signalKind: "gates",
          outcome: changes,
          tree: "t1",
        }),
      ],
      flow,
    );
    expect(seen.task.phase).toBe("checks");
    expect(seen.task.round).toBe(1);
    expect(seen.intents).toEqual(["ReviewBoundsAndLaunchAccounting"]);
    expect(seen.unexplained).toEqual([]);
  });
});

describe("attribution", () => {
  const tasks = [task("a"), task("b", { deps: ["a"] }), task("c")];
  const departures = new Map([
    ["a", [{ seq: 2, intent: "OneFlowEngine" as const }]],
  ]);
  const diff = (slug?: string): ReplayDifference => ({
    index: 0,
    seq: 2,
    step: "checks",
    ...(slug ? { slug } : {}),
    category: "position" as const,
    path: slug ? `tasks.${slug}.position.phase` : "actions",
    baseline: "a",
    candidate: "b",
  });

  it("leaves a difference no departure reaches unnamed, and so the global ones", () => {
    const diffs = [diff("a"), diff("b"), diff("c"), diff()];
    attributeDifferences(diffs, departures, new Map(), tasks, 2);
    expect(diffs.map((d) => d.intentSlugs)).toEqual([
      ["OneFlowEngine"],
      ["OneFlowEngine"],
      undefined,
      undefined,
    ]);
  });

  it("forgets a departure once the task matched again", () => {
    const matchedAt = new Map<string, number>();
    attributeDifferences([], departures, matchedAt, tasks, 3);
    const diffs = [diff("a")];
    attributeDifferences(diffs, departures, matchedAt, tasks, 4);
    expect(diffs[0]!.intentSlugs).toBeUndefined();
  });
});
