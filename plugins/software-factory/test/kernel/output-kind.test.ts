import { describe, expect, it } from "bun:test";
import {
  adjudicationOutput,
  dropUnofferedDismissals,
  generalOutput,
  implementOutput,
  outputKindForName,
  qaOutput,
  reviewOutput,
  taskOutputKindForStep,
} from "../../src/kernel/output-kind.js";
import { stoppedTaskSettlerStep } from "../../src/kernel/pending-signal.js";
import type { FlowStep, Outcome } from "../../src/kernel/types.js";
import { taskOutcome } from "./task-endings-helpers.js";
import { outcome } from "./test-env.js";

const integrated = (extra: Record<string, unknown> = {}): Outcome =>
  ({ ...taskOutcome({ ending: "integrate" }), ...extra }) as Outcome;

describe("OutputKind check", () => {
  it("requires the review verdict, rejects last-call changes, and limits do-not-integrate to the last call", () => {
    expect(reviewOutput.check(integrated())).toContain(
      "verdict is required on a completed review: approve | changes | reject",
    );
    expect(
      reviewOutput.check(integrated({ verdict: "changes" }), {
        lastCall: true,
      }),
    ).toContain(
      'verdict "changes" is not available on the last review call: approve with concerns, or reject',
    );
    const dni = taskOutcome({
      ending: "do-not-integrate",
      wrong: "wrong approach",
      wouldHelp: "use SQLite",
    });
    expect(reviewOutput.check(dni, { lastCall: false })).toContain(
      'ending "do-not-integrate" is only available on the last review call: use ending "integrate" with verdict "changes"',
    );
    expect(reviewOutput.check(dni, { lastCall: true })).toEqual([]);
  });

  it("keeps plain review findings optional but requires them for an adjudicator changes verdict", () => {
    const changes = integrated({ verdict: "changes" });
    expect(reviewOutput.check(changes)).toEqual([]);
    expect(adjudicationOutput.check(changes)).toEqual([
      "verdict changes needs at least one finding",
    ]);
    expect(
      adjudicationOutput.check(
        integrated({
          verdict: "changes",
          findings: ["task.txt:1 needs v2"],
        }),
      ),
    ).toEqual([]);
  });

  it("requires the QA verdict and findings and rejects last-call QA changes", () => {
    expect(qaOutput.check(integrated())).toContain(
      "qa verdict is required on a completed QA turn: accept | changes",
    );
    const changes = integrated({
      qa: { verdict: "changes", findings: [] },
    });
    expect(qaOutput.check(changes)).toContain(
      "qa verdict changes needs at least one finding",
    );
    expect(qaOutput.check(changes, { lastCall: true })).toEqual([
      "qa verdict changes needs at least one finding",
      'qa verdict "changes" is not available on the last acceptance call: accept with concerns, or return no-commit/do-not-integrate',
    ]);
    expect(
      qaOutput.check(integrated({ qa: { verdict: "accept", findings: [] } }), {
        lastCall: true,
      }),
    ).toEqual([]);
  });

  it("requires changeSummary only on completed development work and skips it on stops and spikes", () => {
    const missing = integrated();
    expect(implementOutput.check(missing, { taskKind: "development" })).toEqual(
      [
        "changeSummary is required on a completed development implement or review outcome",
      ],
    );
    expect(implementOutput.check(missing, { taskKind: "spike" })).toEqual([]);
    expect(
      implementOutput.check(
        taskOutcome({
          ending: "no-commit",
          why: "already-done",
          note: "already landed",
        }),
        { taskKind: "development" },
      ),
    ).toEqual([]);
    expect(
      implementOutput.check(integrated({ changeSummary: "added a test" }), {
        taskKind: "development",
      }),
    ).toEqual([]);
  });

  it("validates cited debt ids and reports malformed raw outcomes as schema findings", () => {
    const closing = integrated({
      changeSummary: "closed the debt",
      debtClosed: [{ id: "d1", reason: "removed" }],
    });
    expect(
      implementOutput.check(closing, {
        taskKind: "development",
        knownDebts: new Set(),
      }),
    ).toEqual(["unknown debt id: d1: no ingested debt concern has that id"]);
    expect(
      implementOutput.check(closing, {
        taskKind: "development",
        knownDebts: new Set(["d1"]),
      }),
    ).toEqual([]);
    expect(reviewOutput.check({ ending: { ending: "integrate" } })).not.toEqual(
      [],
    );
    expect(
      qaOutput.check({
        ending: { ending: "integrate" },
        summary: "ok",
        qa: { verdict: "bogus", findings: [] },
      }),
    ).not.toEqual([]);
  });
});

describe("OutputKind decide", () => {
  it("translates task endings, verdicts, QA reports, and legacy statuses", () => {
    expect(implementOutput.decide(integrated())).toEqual({ kind: "pass" });
    expect(
      implementOutput.decide(
        taskOutcome({
          ending: "no-commit",
          why: "already-done",
          note: "done",
        }),
      ),
    ).toEqual({ kind: "end", why: "already-done" });
    expect(
      implementOutput.decide(
        taskOutcome({
          ending: "no-commit",
          why: "moot",
          note: "moot",
        }),
      ),
    ).toEqual({ kind: "end", why: "moot" });
    expect(
      implementOutput.decide(
        taskOutcome({
          ending: "no-commit",
          why: "blocked",
          note: "blocked",
        }),
      ),
    ).toEqual({ kind: "end", why: "blocked" });
    expect(
      implementOutput.decide(
        taskOutcome({
          ending: "do-not-integrate",
          wrong: "wrong",
          wouldHelp: "better",
        }),
      ),
    ).toEqual({ kind: "end", why: "do-not-integrate" });

    expect(reviewOutput.decide(integrated({ verdict: "approve" }))).toEqual({
      kind: "pass",
    });
    expect(reviewOutput.decide(integrated({ verdict: "changes" }))).toEqual({
      kind: "changes",
    });
    expect(reviewOutput.decide(integrated({ verdict: "reject" }))).toEqual({
      kind: "changes",
      reject: true,
    });
    expect(reviewOutput.decide(integrated())).toBeUndefined();
    expect(reviewOutput.decide(integrated({ verdict: "approve" }))).toEqual({
      kind: "pass",
    });
    expect(
      adjudicationOutput.decide(
        integrated({ verdict: "changes", findings: ["a"] }),
      ),
    ).toEqual({ kind: "changes" });

    expect(
      qaOutput.decide(integrated({ qa: { verdict: "accept", findings: [] } })),
    ).toEqual({ kind: "pass" });
    expect(
      qaOutput.decide(
        integrated({ qa: { verdict: "changes", findings: ["a"] } }),
      ),
    ).toEqual({ kind: "changes" });
    expect(qaOutput.decide(integrated())).toBeUndefined();

    expect(
      generalOutput.decide(outcome({ status: "done", version: 2 })),
    ).toEqual({ kind: "pass" });
    expect(
      generalOutput.decide(outcome({ status: "blocked", version: 2 })),
    ).toEqual({ kind: "end", why: "blocked" });
    expect(
      generalOutput.decide(outcome({ status: "failed", version: 2 })),
    ).toEqual({ kind: "end", why: "failed" });
    expect(generalOutput.decide(undefined)).toBeUndefined();
  });

  it("still reads a legacy failed status on a review record as an end", () => {
    const legacy = outcome({ status: "failed", version: 2 });
    expect(reviewOutput.decide(legacy)).toEqual({
      kind: "end",
      why: "failed",
    });
    expect(
      reviewOutput.signalEvidence(legacy, { lastCall: true }),
    ).toBeUndefined();
  });
});

describe("OutputKind signalEvidence, causes, and concern", () => {
  it("words each signal breach with its role label and only for completed answers", () => {
    const missingReview = integrated();
    expect(reviewOutput.signalEvidence(missingReview)).toBe(
      "review turn delivered no review verdict: task step summary",
    );
    expect(adjudicationOutput.signalEvidence(missingReview)).toBe(
      "adjudicate turn delivered no review verdict: task step summary",
    );

    const settler = taskOutputKindForStep(
      stoppedTaskSettlerStep({ steps: [] }),
    );
    expect(settler.signalEvidence(missingReview)).toBe(
      "settler turn delivered no review verdict: task step summary",
    );
    expect(
      settler.signalEvidence(integrated({ verdict: "changes" }), {
        lastCall: true,
      }),
    ).toBe("changes on the last settler call: task step summary");
    expect(
      reviewOutput.signalEvidence(integrated({ verdict: "changes" }), {
        lastCall: true,
      }),
    ).toBe("changes on the last review call: task step summary");
    expect(
      reviewOutput.signalEvidence(integrated({ verdict: "changes" })),
    ).toBeUndefined();

    expect(qaOutput.signalEvidence(integrated())).toBe(
      "qa turn delivered no qa verdict: task step summary",
    );
    expect(
      qaOutput.signalEvidence(
        integrated({ qa: { verdict: "changes", findings: ["a"] } }),
        { lastCall: true },
      ),
    ).toBe("qa changes on the last acceptance call: task step summary");
    expect(
      qaOutput.signalEvidence(
        integrated({ qa: { verdict: "changes", findings: [] } }),
      ),
    ).toBe("qa changes without findings: task step summary");
    expect(
      reviewOutput.signalEvidence(
        taskOutcome({
          ending: "no-commit",
          why: "blocked",
          note: "waiting",
        }),
      ),
    ).toBeUndefined();
  });

  it("builds the end cause and concern only for stopping endings", () => {
    const moot = taskOutcome({
      ending: "no-commit",
      why: "moot",
      note: "already fixed",
    });
    expect(implementOutput.endCause(moot)).toEqual({
      kind: "moot",
      detail: "already fixed",
    });
    expect(implementOutput.endConcern("alpha", moot)).toEqual({
      kind: "plan",
      text: "alpha moot: already fixed",
    });
    const already = taskOutcome({
      ending: "no-commit",
      why: "already-done",
      note: "landed",
    });
    expect(implementOutput.endCause(already)).toEqual({
      kind: "already-done",
      detail: "landed",
    });
    expect(implementOutput.endConcern("alpha", already)).toBeUndefined();
    const dni = taskOutcome({
      ending: "do-not-integrate",
      wrong: "wrong",
      wouldHelp: "better",
    });
    expect(implementOutput.endCause(dni)).toEqual({
      kind: "do-not-integrate",
      detail: "wrong; would help: better",
    });
    expect(implementOutput.endConcern("alpha", dni)).toEqual({
      kind: "risk",
      text: "alpha do not integrate: wrong; would help: better",
    });
    expect(implementOutput.endCause(integrated())).toBeUndefined();
    expect(
      generalOutput.endCause(outcome({ status: "blocked", version: 2 })),
    ).toEqual({ kind: "blocked", detail: "ok" });
    expect(
      generalOutput.endConcern(
        "alpha",
        outcome({ status: "blocked", version: 2 }),
      ),
    ).toBeUndefined();
  });
});

describe("OutputKind accounting and step resolution", () => {
  it("classifies launch kinds, change requests, upscope, findings, and replies", () => {
    expect(reviewOutput.launchKind(integrated({ verdict: "changes" }))).toBe(
      "change-request",
    );
    expect(reviewOutput.launchKind(integrated({ verdict: "reject" }))).toBe(
      "change-request",
    );
    expect(reviewOutput.launchKind(integrated())).toBeUndefined();
    expect(
      qaOutput.launchKind(
        integrated({ qa: { verdict: "changes", findings: ["a"] } }),
      ),
    ).toBe("qa-finding");
    expect(
      qaOutput.launchKind(
        integrated({ qa: { verdict: "accept", findings: [] } }),
      ),
    ).toBeUndefined();
    expect(
      implementOutput.launchKind(
        taskOutcome({
          ending: "no-commit",
          why: "blocked",
          note: "blocked",
        }),
      ),
    ).toBe("failure");
    expect(
      implementOutput.launchKind(outcome({ status: "failed", version: 2 })),
    ).toBe("failure");

    expect(
      reviewOutput.requestsChanges(integrated({ verdict: "changes" })),
    ).toBe(true);
    expect(
      reviewOutput.requestsChanges(integrated({ verdict: "reject" })),
    ).toBe(true);
    expect(
      reviewOutput.requestsChanges(integrated({ verdict: "approve" })),
    ).toBe(false);
    expect(
      qaOutput.requestsChanges(
        integrated({ qa: { verdict: "changes", findings: ["a"] } }),
      ),
    ).toBe(true);
    expect(
      qaOutput.requestsChanges(
        integrated({ qa: { verdict: "accept", findings: [] } }),
      ),
    ).toBe(false);

    expect(
      implementOutput.upscope(
        integrated({
          ending: { ending: "integrate", upscope: "rest remains" },
        }),
      ),
    ).toBe("rest remains");
    expect(implementOutput.upscope(integrated())).toBeUndefined();
    expect(
      reviewOutput.findingsOf(integrated({ findings: ["a", "b"] })),
    ).toEqual(["a", "b"]);
    expect(reviewOutput.hasFindings(integrated({ findings: [" "] }))).toBe(
      false,
    );
    expect(reviewOutput.replyCount(integrated({ replies: [] }))).toBe(0);
    expect(
      reviewOutput.repliesOf(
        integrated({
          replies: [{ finding: 1, reply: "fixed in tests" }],
        }),
      ),
    ).toEqual([{ finding: 1, reply: "fixed in tests" }]);
  });

  it("derives one output kind per step role and keeps the settler distinct", () => {
    const implementStep: FlowStep = {
      id: "implement",
      prompt: "implementer",
      alias: "implementer",
      schema: "implement",
    };
    const reviewStep: FlowStep = {
      id: "review",
      prompt: "reviewer",
      alias: "reviewer",
      review: true,
    };
    const qaStep: FlowStep = {
      id: "qa",
      prompt: "qa",
      alias: "qa",
      qa: true,
    };
    const adjudicateStep: FlowStep = {
      id: "adjudicate",
      prompt: "adjudicator",
      alias: "reviewer",
      adjudicate: "all",
    };
    expect(taskOutputKindForStep(implementStep)).toMatchObject({
      name: "implement",
      summarizesChanges: true,
    });
    expect(taskOutputKindForStep(reviewStep)).toMatchObject({
      name: "review",
      review: true,
      adjudicates: false,
      offersDismiss: true,
      gate: "verdict",
    });
    expect(taskOutputKindForStep(qaStep)).toMatchObject({
      name: "qa",
      gate: "qa",
      qa: true,
      offersDismiss: false,
      summarizesChanges: false,
    });
    expect(taskOutputKindForStep(adjudicateStep)).toMatchObject({
      name: "adjudication",
      adjudicates: true,
      review: false,
      requiresFindingsForChanges: true,
    });
    const settler = taskOutputKindForStep(
      stoppedTaskSettlerStep({ steps: [] }),
    );
    expect(settler).toMatchObject({
      name: "settler",
      label: "settler",
      summarizesChanges: false,
      gate: "verdict",
    });
    expect(outputKindForName("settler")).toMatchObject({
      name: "settler",
      label: "settler",
      summarizesChanges: false,
    });
    expect(taskOutputKindForStep(undefined)).toMatchObject({
      name: "general",
      summarizesChanges: false,
    });
  });

  it("drops a dismiss mark only when the output kind does not offer it", () => {
    const offered = integrated({
      concerns: [{ kind: "debt", text: "x", dismiss: "immaterial" }],
    });
    expect(
      dropUnofferedDismissals(offered, reviewOutput.offersDismiss),
    ).toEqual([]);
    expect(offered.concerns[0]?.dismiss).toBe("immaterial");

    const removed = integrated({
      concerns: [{ kind: "debt", text: "x", dismiss: "immaterial" }],
    });
    expect(
      dropUnofferedDismissals(removed, implementOutput.offersDismiss),
    ).toEqual(["invocation schema: $.concerns[0].dismiss: unexpected field"]);
    expect(removed.concerns[0]?.dismiss).toBeUndefined();
  });
});
