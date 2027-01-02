/** The pure task engine behind derive(), the synthetic histories, and the cutover rules. */
import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { derive } from "../../src/kernel/derive.js";
import { compileFlow } from "../../src/kernel/derive/engine.js";
import { recordOutputKind } from "../../src/kernel/derive/record-kind.js";
import { next } from "../../src/kernel/next.js";
import type {
  FlowDefinition,
  State,
  StepRecord,
  TaskFile,
} from "../../src/kernel/types.js";
import { taskOutcome } from "./task-endings-helpers.js";
import { rec, script, task } from "./helpers.js";
import { shippedFlows } from "./shipped-flows.js";

const FIXTURES = path.resolve(import.meta.dir, "../fixtures/replay");

interface ReplayFixture {
  name: string;
  tasks: TaskFile[];
  records: StepRecord[];
  flows?: Record<string, FlowDefinition>;
}

function loadFixture(name: string): ReplayFixture {
  return JSON.parse(
    fs.readFileSync(path.join(FIXTURES, `${name}.json`), "utf8"),
  ) as ReplayFixture;
}

function actionsFor(
  state: State,
  flows: Record<string, FlowDefinition>,
  slug: string,
) {
  return next(
    state,
    { flows, iterations: 1, planCheckRounds: 0 },
    new Set(),
  ).filter((action) => "slug" in action && action.slug === slug);
}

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

function reduceRecords(
  records: StepRecord[],
  flow: FlowDefinition = FLOW,
): {
  state: State;
  task: State["tasks"][string];
  actions: ReturnType<typeof actionsFor>;
} {
  const tasks = [task("a", { flow: "custom" })];
  const flows = { custom: flow };
  const state = derive(tasks, records, flows);
  return {
    state,
    task: state.tasks.a!,
    actions: actionsFor(state, flows, "a"),
  };
}

describe("task engine synthetic histories", () => {
  it("replays the happy path, orphan turn, QA change request and landing", () => {
    const fixture = loadFixture("happy-path-and-changes");
    const flows = shippedFlows();
    for (let end = 1; end <= fixture.records.length; end += 1) {
      const prefix = fixture.records.slice(0, end);
      const once = derive(fixture.tasks, prefix, flows);
      const again = derive(
        structuredClone(fixture.tasks),
        structuredClone(prefix),
        structuredClone(flows),
      );
      expect(again).toEqual(once);
    }
    const afterImplement = derive(
      fixture.tasks,
      fixture.records.slice(0, 3),
      flows,
    );
    expect(afterImplement.tasks.alpha!.phase).toBe("checks");
    expect(actionsFor(afterImplement, flows, "alpha")).toEqual([
      { kind: "checks", slug: "alpha" },
    ]);
    expect(afterImplement.tasks.alpha!.turns).toBe(1);

    const afterOrphan = derive(
      fixture.tasks,
      fixture.records.slice(0, 5),
      flows,
    );
    expect(afterOrphan.tasks.alpha!.phase).toBe("qa");
    expect(actionsFor(afterOrphan, flows, "alpha")).toEqual([
      { kind: "step", slug: "alpha", step: "qa", round: 1 },
    ]);
    expect(afterOrphan.tasks.alpha!.turns).toBe(1);

    const afterChanges = derive(
      fixture.tasks,
      fixture.records.slice(0, 6),
      flows,
    );
    expect(afterChanges.tasks.alpha!.phase).toBe("implement");
    expect(afterChanges.tasks.alpha!.round).toBe(2);
    expect(afterChanges.tasks.alpha!.launches.qa).toEqual({
      glitches: 0,
      changeRequests: 1,
      failures: 0,
    });

    const final = derive(fixture.tasks, fixture.records, flows);
    expect(final.tasks.alpha!.status).toBe("merged");
    expect(final.tasks.alpha!.phase).toBe("done");
    expect(final.tasks.alpha!.commit).toBe("abc1234567890");
  });

  it("resumes an old-reducer history with a first-red settler record under the new engine", () => {
    const fixture = loadFixture("pending-signal-and-settler");
    const flows = shippedFlows();
    const task = fixture.tasks[0]!;
    const firstRed = derive(fixture.tasks, fixture.records.slice(0, 2), flows);
    // New rules repair a first red at once; a legacy settler turn in the history
    // still resumes the old grant path without losing the run.
    expect(firstRed.tasks[task.slug]!.phase).toBe("implement");
    expect(firstRed.tasks[task.slug]!.gateFix).toBe(true);
    expect(firstRed.tasks[task.slug]!.pendingSignal).toBeUndefined();

    for (let end = 1; end <= fixture.records.length; end += 1) {
      const prefix = fixture.records.slice(0, end);
      expect(derive(fixture.tasks, prefix, flows)).toEqual(
        derive(
          structuredClone(fixture.tasks),
          structuredClone(prefix),
          structuredClone(flows),
        ),
      );
    }
    const final = derive(fixture.tasks, fixture.records, flows);
    expect(final.tasks.beta!.status).toBe("merged");
    expect(final.tasks.beta!.settlerCalls).toBe(1);
  });

  it("replays conflict resolve, a blocked proposal waiting for its reviewer, and already-done", () => {
    const fixture = loadFixture("conflict-resolve-and-ending");
    const flows = shippedFlows();
    for (let end = 1; end <= fixture.records.length; end += 1) {
      const prefix = fixture.records.slice(0, end);
      expect(derive(fixture.tasks, prefix, flows)).toEqual(
        derive(
          structuredClone(fixture.tasks),
          structuredClone(prefix),
          structuredClone(flows),
        ),
      );
    }
    const afterConflict = derive(
      fixture.tasks,
      fixture.records.slice(0, 5),
      flows,
    );
    expect(afterConflict.tasks.gamma!.phase).toBe("resolve");
    expect(actionsFor(afterConflict, flows, "gamma")).toEqual([
      { kind: "step", slug: "gamma", step: "resolve", round: 1 },
    ]);

    const afterResolve = derive(
      fixture.tasks,
      fixture.records.slice(0, 6),
      flows,
    );
    expect(afterResolve.tasks.gamma!.phase).toBe("qa");
    expect(afterResolve.tasks.gamma!.round).toBe(2);

    const afterBlocked = derive(
      fixture.tasks,
      fixture.records.slice(0, 7),
      flows,
    );
    expect(afterBlocked.tasks.delta!.phase).toBe("review");
    expect(afterBlocked.tasks.delta!.park).toBeUndefined();
    expect(actionsFor(afterBlocked, flows, "delta")).toEqual([
      { kind: "step", slug: "delta", step: "review", round: 1 },
    ]);

    const afterAlreadyDone = derive(
      fixture.tasks,
      fixture.records.slice(0, 8),
      flows,
    );
    expect(afterAlreadyDone.tasks.epsilon!.phase).toBe("finish");
    expect(actionsFor(afterAlreadyDone, flows, "epsilon")).toEqual([
      {
        kind: "finish",
        slug: "epsilon",
        cause: { kind: "already-done", detail: "already landed" },
      },
    ]);
    const afterFinish = derive(
      fixture.tasks,
      fixture.records.slice(0, 9),
      flows,
    );
    expect(afterFinish.tasks.epsilon!.status).toBe("finished");
    expect(afterFinish.tasks.epsilon!.cause).toEqual({
      kind: "already-done",
      detail: "already landed",
    });
    expect(
      derive(fixture.tasks, fixture.records, flows).tasks.gamma!.status,
    ).toBe("merged");
  });

  it("replays a writable spike ending, an edited flow without QA, and partial PM records", () => {
    const fixture = loadFixture("spike-and-edited-flow");
    const flows = { ...shippedFlows(), ...fixture.flows };
    for (let end = 1; end <= fixture.records.length; end += 1) {
      const prefix = fixture.records.slice(0, end);
      expect(derive(fixture.tasks, prefix, flows)).toEqual(
        derive(
          structuredClone(fixture.tasks),
          structuredClone(prefix),
          structuredClone(flows),
        ),
      );
    }
    const afterReview = derive(
      fixture.tasks,
      fixture.records.slice(0, 3),
      flows,
    );
    expect(afterReview.tasks["zeta-spike"]!.phase).toBe("finish");
    expect(actionsFor(afterReview, flows, "zeta-spike")).toEqual([
      { kind: "finish", slug: "zeta-spike" },
    ]);
    expect(
      derive(fixture.tasks, fixture.records.slice(0, 4), flows).tasks[
        "zeta-spike"
      ]!.status,
    ).toBe("finished");

    const afterPartialPm = derive(
      fixture.tasks,
      fixture.records.slice(0, 6),
      flows,
    );
    expect(afterPartialPm.tasks["eta-edited"]!.turns).toBe(0);
    expect(afterPartialPm.tasks["eta-edited"]!.phase).toBe("implement");

    const afterChecks = derive(
      fixture.tasks,
      fixture.records.slice(0, 8),
      flows,
    );
    expect(afterChecks.tasks["eta-edited"]!.phase).toBe("review");
    expect(actionsFor(afterChecks, flows, "eta-edited")).toEqual([
      { kind: "step", slug: "eta-edited", step: "review", round: 1 },
    ]);
    expect(
      derive(fixture.tasks, fixture.records, flows).tasks["eta-edited"]!.status,
    ).toBe("merged");
  });
});

describe("task engine cutover rules", () => {
  it("repairs a red gate at once and bounds a step repairing its own tree", () => {
    const once = reduceRecords([turn(1, "edit"), red(2)]);
    expect(once.task.phase).toBe("edit");
    expect(once.task.gateFix).toBe(true);
    expect(once.actions).toEqual([
      { kind: "step", slug: "a", step: "edit", round: 1 },
    ]);
    const spent = reduceRecords([
      turn(1, "edit"),
      red(2),
      turn(3, "edit"),
      red(4),
    ]);
    expect(spent.task.phase).toBe("arbiter");
    expect(spent.task.pendingSignal?.kind).toBe("gates");
  });

  it("keeps a red gate owed through an approval", () => {
    const seen = reduceRecords([
      turn(1, "edit"),
      red(2),
      turn(3, "judge", { outcome: approve, tree: "t1" }),
    ]);
    expect(seen.task.gateFix).toBe(true);
    expect(seen.task.phase).toBe("edit");
  });

  it("does not let an unadjudicated settler approval clear a red gate", () => {
    const seen = reduceRecords([
      turn(1, "edit"),
      red(2),
      turn(3, "edit"),
      red(4),
      turn(5, "arbiter", { signalKind: "gates", outcome: approve, tree: "t3" }),
    ]);
    expect(seen.task.phase).toBe("edit");
    expect(seen.task.gateFix).toBe(true);
  });

  it("holds the task without parking it when the stuck step cannot decide", () => {
    const tasks = [
      task("a", { flow: "custom" }),
      task("b", { flow: "custom", deps: ["a"] }),
    ];
    const flows = { custom: FLOW };
    const records = [
      turn(1, "edit"),
      red(2),
      turn(3, "edit"),
      red(4),
      turn(5, "arbiter", { signalKind: "gates", outcome: undefined }),
    ];
    const state = derive(tasks, records, flows);
    expect(state.tasks.a!.status).toBe("pending");
    expect(state.tasks.a!.phase).toBe("held");
    expect(state.tasks.a!.cause?.kind).toBe("held");
    expect(state.tasks.a!.cause?.detail).toContain("settler");
    expect(state.tasks.a!.park).toBeUndefined();
    expect(state.tasks.b!.status).toBe("pending");
    expect(actionsFor(state, flows, "a")).toEqual([]);
    expect(derive(tasks, records, flows)).toEqual(state);
  });

  it("routes a blocked proposal through the reviewer and keeps its outcome", () => {
    const blocked = turn(1, "draft", {
      outcome: { ...done, status: "blocked", summary: "needs access" },
    });
    const waiting = reduceRecords([blocked]);
    expect(waiting.task.phase).toBe("judge");
    expect(waiting.task.park).toBeUndefined();
    expect(waiting.actions).toEqual([
      { kind: "step", slug: "a", step: "judge", round: 1 },
    ]);

    const agreed = reduceRecords([
      blocked,
      turn(2, "judge", { outcome: approve, tree: "t1" }),
    ]);
    expect(agreed.task.park?.kind).toBe("blocked");
    expect(agreed.actions.map((action) => action.kind)).toEqual(["park"]);

    const disputed = reduceRecords([
      blocked,
      turn(2, "judge", { outcome: changes, tree: "t1" }),
    ]);
    expect(disputed.task.phase).toBe("edit");
    expect(disputed.task.launches.judge?.changeRequests).toBe(1);
  });

  it("spends nothing of a listed stuck step on a stray settler record", () => {
    const flow: FlowDefinition = {
      steps: [{ id: "draft" }, { id: "judge", review: true }],
      on: { stuck: { id: "judge", review: true } },
    };
    const seen = reduceRecords(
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
  });

  it("reads an earlier turn by its recorded output kind after the flow is edited", () => {
    const edited: FlowDefinition = {
      steps: [
        { id: "stepA", review: true },
        { id: "stepB", review: true },
      ],
    };
    const record = rec(1, {
      step: "stepA",
      outputKind: "implement",
      flowRevision: "old-flow-revision",
      tree: "t1",
      commit: "c1",
      stop: { kind: "done" },
      outcome: taskOutcome(
        { ending: "integrate" },
        { changeSummary: "change" },
      ),
    });
    const tasks = [task("a", { flow: "edited" })];
    const flows = { edited };
    const state = derive(tasks, [record], flows);
    expect(state.tasks.a!.phase).toBe("checks");
    expect(actionsFor(state, flows, "a")).toEqual([
      { kind: "checks", slug: "a" },
    ]);
  });

  it("does not read an untyped earlier turn with another flow revision's step settings", () => {
    const edited: FlowDefinition = {
      steps: [{ id: "stepA", review: true }],
    };
    const flow = compileFlow(edited, task("a", { flow: "edited" }));
    const legacy = rec(1, { step: "stepA", flowRevision: "old-flow-revision" });
    expect(recordOutputKind(flow, legacy).name).toBe("general");
    expect(
      recordOutputKind(flow, { ...legacy, flowRevision: flow.revision }).name,
    ).toBe("review");
    expect(recordOutputKind(flow, rec(1, { step: "stepA" })).name).toBe(
      "review",
    );
  });
});
