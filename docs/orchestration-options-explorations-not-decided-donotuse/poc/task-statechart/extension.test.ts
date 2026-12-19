import { describe, expect, it } from "bun:test";
import { createFoldSession } from "./fold.ts";
import { rec, script, task } from "../../../../plugins/software-factory/test/kernel/helpers.js";

const extensionFlow = {
  steps: [
    { id: "research", prompt: "implementer", alias: "implementer" },
    { id: "implement", prompt: "implementer", alias: "implementer" },
    { id: "style", prompt: "implementer", alias: "implementer" },
    {
      id: "browser",
      prompt: "qa",
      alias: "qa",
      qa: true,
      changeRequests: 1,
      deliverable: "verdict",
    },
    {
      id: "review",
      prompt: "reviewer",
      alias: "reviewer",
      review: true,
      changeRequests: 2,
      deliverable: "verdict",
    },
    { id: "resolve", prompt: "steward", alias: "steward" },
  ],
  routes: { fixTarget: "implement", "browser.changes": "style" },
};

function done(step: string, summary: string, extra: Record<string, unknown> = {}) {
  return {
    status: "done" as const,
    summary,
    concerns: [],
    forward: [],
    ...extra,
  };
}

describe("flows extension: optional routes", () => {
  it("review changes return to implement (research not replayed), browser changes return to style", () => {
    const flow = extensionFlow;
    const t = task("a", { flow: "extension", kind: "development" });
    const s = createFoldSession(t, flow as never);
    let seq = 1;
    const nextRound = () => s.summary().round;
    const sendAgent = (step: string, outcome: unknown) => {
      const round = nextRound();
      const r = rec(seq++, {
        step,
        round,
        tree: `tree-${seq}`,
        outcome: outcome as never,
      });
      s.send(r);
      // Kernel's mechanical commit record after every agent turn.
      s.send(script(seq++, { step: "commit", round, ok: true, tree: `tree-${seq}` }));
      return s.snapshot();
    };
    const sendChecksGreen = () => {
      const round = nextRound();
      s.send(script(seq++, { step: "checks", round, ok: true, checks: [] }));
      return s.snapshot();
    };

    let snap = sendAgent("research", done("research", "researched"));
    expect(snap.value).toEqual({ active: { implement: "sync" } });
    snap = sendAgent("implement", done("implement", "implemented"));
    expect(snap.value).toEqual({ active: { style: "sync" } });
    snap = sendAgent("style", done("style", "styled"));
    // Next step is the QA browser acceptance step: checks run before it.
    expect(s.summary().phase).toBe("checks");
    snap = sendChecksGreen();
    expect(snap.value).toEqual({ active: { browser: "sync" } });

    // browser.changes returns to style (round increments, style runs again).
    snap = sendAgent("browser", {
      ...done("browser", "1. task.txt:1 needs v2"),
      qa: { verdict: "changes", findings: ["task.txt:1 needs v2"] },
    });
    expect(s.summary().phase).toBe("style");
    expect(snap.value).toEqual({ active: { style: "sync" } });
    const roundAfterBrowserChanges = s.summary().round;

    // style -> checks -> browser -> accept -> checks -> review
    snap = sendAgent("style", done("style", "restyled"));
    expect(s.summary().phase).toBe("checks");
    snap = sendChecksGreen();
    expect(snap.value).toEqual({ active: { browser: "sync" } });
    snap = sendAgent("browser", {
      ...done("browser", "browser accepted"),
      qa: { verdict: "accept", findings: [] },
    });
    expect(s.summary().phase).toBe("checks");
    snap = sendChecksGreen();
    expect(snap.value).toEqual({ active: { review: "sync" } });

    // review changes return to implement via fixTarget; research is not replayed.
    snap = sendAgent("review", {
      ...done("review", "1. task.txt:1 needs v3"),
      verdict: "changes",
      findings: ["task.txt:1 needs v3"],
    });
    expect(s.summary().phase).toBe("implement");
    expect(snap.value).toEqual({ active: { implement: "sync" } });
    expect(s.summary().round).toBeGreaterThan(roundAfterBrowserChanges);

    // Research is only due at the start: no transition from implement back to it.
    expect(Object.keys((snap.value as { active: Record<string, unknown> }).active)).toEqual([
      "implement",
    ]);
  });

  it("routes kernel outcomes too (checks.red, implement.noOutcome)", () => {
    const routesFlow = {
      steps: [
        { id: "implement", prompt: "implementer", alias: "implementer" },
        { id: "style", prompt: "implementer", alias: "implementer" },
        {
          id: "review",
          prompt: "reviewer",
          alias: "reviewer",
          review: true,
          changeRequests: 2,
        },
      ],
      routes: {
        "checks.red": "style",
        "implement.noOutcome": "style",
      },
    };
    const t = task("a", { flow: "routes-flow", kind: "development" });
    let seq = 1;
    const s = createFoldSession(t, routesFlow as never);
    const send = (r: ReturnType<typeof rec>) => {
      s.send(r);
      return s.summary();
    };
    // implement turn with no outcome: absent route today's productive turn
    // advances to checks; with implement.noOutcome it routes to style.
    const summary1 = send(
      rec(seq++, { step: "implement", round: 1, tree: "t1", outcome: undefined }),
    );
    expect(summary1.phase).toBe("style");
    send(script(seq++, { step: "commit", round: 1, ok: true, tree: "t1" }));
    // style done -> checks before review
    send(
      rec(seq++, {
        step: "style",
        round: 1,
        tree: "t2",
        outcome: done("style", "styled"),
      }),
    );
    send(script(seq++, { step: "commit", round: 1, ok: true, tree: "t2" }));
    expect(s.summary().phase).toBe("checks");
    // red checks -> first-run gates signal -> decide changes grants gate fix
    s.send(
      script(seq++, {
        step: "checks",
        round: 1,
        ok: false,
        checks: [
          {
            name: "unit",
            ok: false,
            summary: "exit 1",
            output: "boom",
            fingerprint: "unit",
          },
        ],
      }),
    );
    expect(s.summary().pendingSignalKind).toBe("gates");
    const decideSummary = send(
      rec(seq++, {
        step: "decide",
        round: 1,
        outcome: { ...done("decide", "fix it"), verdict: "changes" },
      }),
    );
    expect(decideSummary.phase).toBe("style");
  });
});
