import { expect, test } from "bun:test";
import { DEFAULT_FLOWS } from "../../../../plugins/software-factory/src/kernel/derive-task.js";
import { fold, type Outcome } from "./engine.ts";
import { summaryOf } from "./fold.ts";
import { makeFlow } from "./tables.ts";

const base = makeFlow(DEFAULT_FLOWS["implement-review"]!, "development");
const o = (pairs: string): Outcome[] =>
  pairs.split(" ").map((p) => {
    const [step, outcome] = p.split(".");
    const changeRequests =
      outcome === "changes" || outcome === "reject" ? true : undefined;
    return {
      step: step!,
      outcome: outcome!,
      ...(changeRequests ? { changeRequests } : {}),
      outcomeStatus: "done",
    };
  });

test("happy path runs checks before each acceptance step and merges", () => {
  const s = fold(base, o("implement.done checks.green qa.accept review.approve merge.ok"));
  expect(summaryOf(s)).toMatchObject({ phase: "done", round: 1 });
});

test("review changes rewind to the first step by default", () => {
  const s = fold(base, o("implement.done checks.green qa.accept review.changes"));
  expect(s).toMatchObject({ at: "implement", round: 2, verdict: "changes" });
  expect(summaryOf(s)).toMatchObject({ phase: "implement", round: 2, verdict: "changes" });
});

test("reject is a change request until the bound, then parks", () => {
  const cycle = "implement.done checks.green qa.accept review.reject";
  expect(fold(base, o([cycle, cycle].join(" ")))).toMatchObject({ at: "implement", round: 3 });
  const parked = fold(base, o([cycle, cycle, cycle].join(" ")));
  expect(summaryOf(parked)).toMatchObject({ phase: "parked", parkKind: "change-requests-exhausted" });
});

test("changes past the bound raise the decider; approve resumes into checks", () => {
  const cycle = "implement.done checks.green qa.accept review.changes";
  const s = fold(base, o([cycle, cycle, cycle].join(" ")));
  expect(summaryOf(s)).toMatchObject({ phase: "decide", pendingSignalKind: "invalid-outcome" });
  const resumed = fold(base, o([cycle, cycle, cycle, "decide.approve"].join(" ")));
  expect(resumed.at).toBe("checks");
  const merged = fold(base, o([cycle, cycle, cycle, "decide.approve", "checks.green", "merge.ok"].join(" ")));
  expect(summaryOf(merged)).toMatchObject({ phase: "done" });
});

test("first red goes to the decider, later reds are gate fixes", () => {
  const red = fold(base, [
    ...o("implement.done"),
    { step: "checks", outcome: "red", names: ["unit"], failure: "unit (exit 1)" },
  ]);
  expect(summaryOf(red)).toMatchObject({ phase: "decide", pendingSignalKind: "gates" });
});

test("merge conflict gets one resolve turn, a second conflict goes to the decider", () => {
  const land = "implement.done checks.green qa.accept review.approve";
  const resolved = fold(base, o(`${land} merge.conflict resolve.done merge.ok`));
  expect(summaryOf(resolved)).toMatchObject({ phase: "done" });
  const again = fold(base, o(`${land} merge.conflict resolve.done checks.green merge.conflict`));
  expect(summaryOf(again)).toMatchObject({ phase: "decide", pendingSignalKind: "conflict" });
});

test("project routes: fixTarget override and browser change target", () => {
  const def = {
    steps: [
      { id: "research" },
      { id: "implement" },
      { id: "style" },
      { id: "browser", qa: true, changeRequests: 1 },
      ...DEFAULT_FLOWS["implement-review"]!.steps.slice(1),
    ],
  };
  const ui = makeFlow(def, "development", {
    routes: {
      fixTarget: "implement",
      "browser.changes": { to: "style" },
    },
  });
  const s1 = fold(ui, [
    ...o("research.done implement.done style.done checks.green"),
    { step: "browser", outcome: "changes", changeRequests: true, qaFindings: 1 },
  ]);
  expect(s1).toMatchObject({ at: "style" });
  const s2 = fold(ui, o("research.done implement.done style.done checks.green browser.accept qa.accept review.changes"));
  expect(s2.at).toBe("implement");
});

test("an outcome without a route is a config error", () => {
  expect(() => fold(base, [{ step: "implement", outcome: "overflow-missing" }])).toThrow(
    "no route for implement.overflow-missing",
  );
});
