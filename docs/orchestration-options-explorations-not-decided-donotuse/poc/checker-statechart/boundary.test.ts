import { describe, expect, it } from "bun:test";

import {
  awaitingCheck,
  boundaryOutput,
  completeCheck,
  scopeKey,
  startBoundary,
  type BoundaryInput,
  type CheckOutcome,
  type GateView,
  type Scope,
} from "./boundary.ts";

function input(overrides: Partial<BoundaryInput> = {}): BoundaryInput {
  return {
    planExists: true,
    forced: {},
    epics: ["alpha", "beta"],
    windowGate: () => "check",
    windowRouted: () => false,
    windowBudgetSpent: () => false,
    readyWork: () => true,
    ...overrides,
  };
}

function keyOf(scope: Scope): string {
  return scopeKey(scope);
}

describe("boundary statechart sample", () => {
  it("skips the checker when there is no plan, then the gate consults", () => {
    let readyWorkCalls = 0;
    const snap = startBoundary(
      input({
        planExists: false,
        epics: ["alpha", "beta"],
        readyWork: () => {
          readyWorkCalls++;
          return true;
        },
      }),
    );
    const out = boundaryOutput(snap);
    expect(awaitingCheck(snap)).toBeNull();
    expect(out.state).toBe("consult");
    expect(out.decision).toBe("consult");
    expect(out.cause).toBe("no plan exists");
    expect(out.checksDue).toEqual([]);
    expect(readyWorkCalls).toBe(0);
  });

  it("keeps forced reasons ahead of no-plan and pending steer", () => {
    for (const [forced, expectedCause] of [
      [{ relaunch: true, drainedEpics: 2, urgentSteer: true }, "relaunch"],
      [{ drainedEpics: 2, urgentSteer: true }, "drained epic escalation"],
      [{ urgentSteer: true }, "urgent steer"],
    ] as const) {
      const snap = startBoundary(
        input({
          planExists: false,
          forced,
          pendingSteer: true,
          readyWork: () => true,
        }),
      );
      const out = boundaryOutput(snap);
      expect(out.state).toBe("consult");
      expect(out.cause).toBe(expectedCause);
      expect(out.checksDue).toEqual([]);
    }
  });

  it("runs one status-only goal check before a forced consult", () => {
    for (const [forced, expectedCause] of [
      [{ relaunch: true }, "relaunch"],
      [{ drainedEpics: 1 }, "drained epic escalation"],
      [{ urgentSteer: true }, "urgent steer"],
    ] as const) {
      for (const outcome of [
        { kind: "clean", routed: true },
        { kind: "continued" },
        { kind: "baseline", findings: ["ignored by status-only"] },
      ] as const) {
        let readyWorkCalls = 0;
        const started = startBoundary(
          input({
            forced,
            readyWork: () => {
              readyWorkCalls++;
              return true;
            },
          }),
        );
        const awaiting = awaitingCheck(started);
        expect(started.value).toBe("statusOnlyGoalCheck");
        expect(started.hasTag("awaiting-check")).toBe(true);
        expect(started.hasTag("status-only")).toBe(true);
        expect(awaiting).toEqual({
          scope: { kind: "goal" },
          statusOnly: true,
        });
        expect(boundaryOutput(started).checksDue).toEqual([
          { scope: { kind: "goal" }, statusOnly: true },
        ]);

        const finished = completeCheck(started, outcome as CheckOutcome);
        const out = boundaryOutput(finished);
        expect(out.state).toBe("consult");
        expect(out.decision).toBe("consult");
        expect(out.cause).toBe(expectedCause);
        expect(out.checksDue).toHaveLength(1);
        expect(readyWorkCalls).toBe(0);
      }
    }
  });

  it("blocks on a forced status-only checker infra stop", () => {
    const started = startBoundary(input({ forced: { relaunch: true } }));
    const finished = completeCheck(started, {
      kind: "infra",
      cause: "quota",
    });
    const out = boundaryOutput(finished);
    expect(out.state).toBe("blocked");
    expect(out.decision).toBe("blocked");
    expect(out.cause).toBe(
      "plan checker stopped on infrastructure: quota",
    );
  });

  it("visits epics in injected order, skips by window, then checks the goal", () => {
    const gates: Record<string, "check" | "consult"> = {
      e1: "check",
      e2: "consult",
      e3: "check",
      goal: "check",
    };
    const snapshots: string[] = [];
    let current = startBoundary(
      input({
        epics: ["e1", "e2", "e3"],
        windowGate: (scope) => gates[keyOf(scope)] ?? "check",
        windowRouted: (scope) => scope.kind === "epic" && scope.epic === "e2",
      }),
    );
    let awaiting = awaitingCheck(current);
    expect(awaiting?.scope).toEqual({ kind: "epic", epic: "e1" });
    expect(boundaryOutput(current).checksDue.map((due) => keyOf(due.scope))).toEqual([
      "e1",
    ]);

    for (let turn = 0; turn < 3; turn++) {
      const next = awaitingCheck(current);
      if (next === null) break;
      snapshots.push(keyOf(next.scope));
      current = completeCheck(current, { kind: "clean", routed: false });
    }
    expect(snapshots).toEqual(["e1", "e3", "goal"]);
    expect(boundaryOutput(current).checksDue.map((due) => keyOf(due.scope))).toEqual([
      "e1",
      "e3",
      "goal",
    ]);
    const out = boundaryOutput(current);
    expect(out.state).toBe("consult");
    expect(out.cause).toBe("the plan checker routed to the architect");
    expect(out.routed).toBe(true);

    // The same machine with reversed epic data checks in the injected order.
    let ordered = startBoundary(
      input({ epics: ["beta", "alpha"] }),
    );
    expect(awaitingCheck(ordered)?.scope).toEqual({
      kind: "epic",
      epic: "beta",
    });
    ordered = completeCheck(ordered, { kind: "clean", routed: false });
    expect(awaitingCheck(ordered)?.scope).toEqual({
      kind: "epic",
      epic: "alpha",
    });
  });

  it("returns continued work straight to waves without checking the goal", () => {
    const started = startBoundary(input({ epics: ["alpha"] }));
    expect(awaitingCheck(started)?.scope).toEqual({
      kind: "epic",
      epic: "alpha",
    });
    const finished = completeCheck(started, { kind: "continued" });
    const out = boundaryOutput(finished);
    expect(out.state).toBe("waves");
    expect(out.decision).toBe("waves");
    expect(out.cause).toBeUndefined();
    expect(out.checksDue.map((due) => keyOf(due.scope))).toEqual(["alpha"]);

    const goalStarted = startBoundary(input({ epics: [] }));
    expect(awaitingCheck(goalStarted)).toEqual({
      scope: { kind: "goal" },
      statusOnly: false,
    });
    const goalFinished = completeCheck(goalStarted, { kind: "continued" });
    expect(boundaryOutput(goalFinished).state).toBe("waves");
    expect(boundaryOutput(goalFinished).cause).toBeUndefined();
  });

  it("returns a baseline exit to waves with the findings cause", () => {
    const started = startBoundary(input({ epics: ["alpha"] }));
    const finished = completeCheck(started, {
      kind: "baseline",
      findings: ["finding one", "finding two"],
    });
    const out = boundaryOutput(finished);
    expect(out.state).toBe("waves");
    expect(out.decision).toBe("waves");
    expect(out.cause).toBe(
      "PM ladder routed to the architect: finding one; finding two",
    );
  });

  it("blocks on an ordinary checker infra stop", () => {
    const started = startBoundary(input({ epics: ["alpha"] }));
    const finished = completeCheck(started, {
      kind: "infra",
      cause: "quota",
    });
    const out = boundaryOutput(finished);
    expect(out.state).toBe("blocked");
    expect(out.cause).toBe(
      "plan checker stopped on infrastructure: quota",
    );
  });

  it("delegates the gate ready-work decision to the injected guard", () => {
    let seen: GateView | undefined;
    const ready = input({
      epics: [],
      windowGate: () => "consult",
      windowBudgetSpent: () => false,
      readyWork: (view) => {
        seen = view;
        return true;
      },
    });
    let current = startBoundary(ready);
    // Goal skipped by its window gate: no check turn was due.
    expect(awaitingCheck(current)).toBeNull();
    expect(boundaryOutput(current).checksDue).toEqual([]);
    const out = boundaryOutput(current);
    expect(out.state).toBe("waves");
    expect(out.decision).toBe("waves");
    expect(out.cause).toBe(
      "dispatchable ready plan work exists; consult skipped, dispatch resumes",
    );
    expect(seen?.planExists).toBe(true);
    expect(seen?.checkerRouted).toBe(false);
    expect(seen?.budgetSpent).toBe(false);
    expect(seen?.epicIndex).toBe(0);

    const notReady = startBoundary(
      input({
        epics: [],
        windowGate: () => "consult",
        readyWork: () => false,
      }),
    );
    expect(boundaryOutput(notReady).state).toBe("consult");
    expect(boundaryOutput(notReady).cause).toBe(
      "no dispatchable ready plan work remains",
    );

    const pending = startBoundary(
      input({
        epics: [],
        windowGate: () => "consult",
        pendingSteer: true,
        readyWork: () => true,
      }),
    );
    expect(boundaryOutput(pending).state).toBe("consult");
    expect(boundaryOutput(pending).cause).toBe(
      "a pending steer awaits the architect",
    );
  });

  it("carries a spent checker budget through the gate skip without routing", () => {
    const spent = startBoundary(
      input({
        epics: [],
        windowGate: () => "consult",
        windowBudgetSpent: () => true,
        readyWork: () => true,
      }),
    );
    const out = boundaryOutput(spent);
    expect(out.state).toBe("waves");
    expect(out.budgetSpent).toBe(true);
    expect(out.routed).toBe(false);
    expect(out.cause).toBe(
      "dispatchable ready plan work remains and the checker budget is spent; consult skipped, dispatch resumes",
    );
  });

  it("consults when a goal check is routed even with ready work", () => {
    const started = startBoundary(input({ epics: [] }));
    expect(awaitingCheck(started)?.scope).toEqual({ kind: "goal" });
    const finished = completeCheck(started, { kind: "clean", routed: true });
    const out = boundaryOutput(finished);
    expect(out.state).toBe("consult");
    expect(out.routed).toBe(true);
    expect(out.cause).toBe("the plan checker routed to the architect");
  });
});
