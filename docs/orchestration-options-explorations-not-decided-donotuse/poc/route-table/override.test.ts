import { expect, test } from "bun:test";
import { fold, type Outcome } from "./engine.ts";
import { summaryOf } from "./fold.ts";
import { makeFlow } from "./tables.ts";

const def = {
  steps: [
    { id: "research" },
    { id: "implement" },
    { id: "style" },
    { id: "browser", qa: true, changeRequests: 1 },
    { id: "qa", qa: true, changeRequests: 2 },
    { id: "review", review: true, changeRequests: 2 },
  ],
};

const baseline = makeFlow(def, "development", {
  routes: { fixTarget: "implement" },
});
const ui = makeFlow(def, "development", {
  routes: { fixTarget: "implement", "browser.changes": { to: "style" } },
});
const uiSpent = makeFlow(def, "development", {
  routes: {
    fixTarget: "implement",
    "browser.changes": { to: "style", spent: "decide" },
  },
});

function done(step: string, round = 1): Outcome {
  return {
    step,
    outcome: "done",
    event: "TURN_DONE",
    round,
    outcomeStatus: "done",
    tree: `t-${step}-${round}`,
  };
}

function green(tree: string): Outcome {
  return { step: "checks", outcome: "green", tree };
}

function browserChanges(round = 1): Outcome {
  return {
    step: "browser",
    outcome: "changes",
    event: "TURN_DONE",
    round,
    outcomeStatus: "done",
    changeRequests: true,
    qaFindings: 1,
    hasSummary: true,
    summary: "1. fix",
  };
}

function firstChange(): Outcome[] {
  return [
    done("research"),
    done("implement"),
    done("style"),
    green("t-checks-1"),
    browserChanges(),
  ];
}

test("browser.changes override keeps rule bookkeeping and only changes position", () => {
  const baseState = fold(baseline, firstChange());
  const uiState = fold(ui, firstChange());
  expect(uiState.at).toBe("style");
  expect(baseState.at).toBe("implement");
  expect(uiState.verdict).toBe("changes");
  expect(uiState.changes).toBe(true);
  expect(uiState.crqs.browser).toBe(1);
  expect(uiState.calls.browser).toBe(1);
  expect(uiState.used).toEqual(baseState.used);
  expect(uiState.pending).toEqual(baseState.pending);
  const { at: _uiAt, ...uiBookkeeping } = uiState;
  const { at: _baseAt, ...baseBookkeeping } = baseState;
  expect(uiBookkeeping).toEqual(baseBookkeeping);
});

test("second browser.changes past bound raises the default signal kind", () => {
  const baseSecond = fold(baseline, [
    ...firstChange(),
    done("implement"),
    done("style"),
    green("t-checks-2"),
    browserChanges(2),
  ]);
  const uiSecond = fold(ui, [
    ...firstChange(),
    done("style", 2),
    green("t-checks-2"),
    browserChanges(2),
  ]);
  const spentSecond = fold(uiSpent, [
    ...firstChange(),
    done("style", 2),
    green("t-checks-2"),
    browserChanges(2),
  ]);
  expect(summaryOf(baseSecond)).toMatchObject({
    phase: "decide",
    pendingSignalKind: "invalid-outcome",
  });
  expect(summaryOf(uiSecond)).toMatchObject({
    phase: "decide",
    pendingSignalKind: "invalid-outcome",
  });
  expect(summaryOf(spentSecond)).toMatchObject({
    phase: "decide",
    pendingSignalKind: "invalid-outcome",
  });
  expect(summaryOf(uiSecond).pendingSignalKind).toBe(
    summaryOf(baseSecond).pendingSignalKind,
  );
});

test("makeFlow rejects a plain target on a rule-owned route", () => {
  expect(() =>
    makeFlow(def, "development", { routes: { "qa.changes": "style" } }),
  ).toThrow(/owned by rule "qaChanges"/);
});
