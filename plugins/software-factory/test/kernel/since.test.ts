import { describe, expect, it } from "bun:test";
import type { CheckResult } from "../../src/core/checks/types.js";
import {
  firstBySlug,
  inWindow,
  parseSinceBound,
  deliveredConcerns,
  windowRecords,
} from "../../src/kernel/record-window.js";
import { collectSince } from "../../src/kernel/since.js";
import { renderSince } from "../../src/kernel/since-render.js";
import type {
  Cause,
  State,
  StepRecord,
  TaskFile,
  TaskState,
  TaskStatus,
} from "../../src/kernel/types.js";

function rec(partial: Partial<StepRecord> & { seq: number }): StepRecord {
  return {
    iteration: 1,
    step: "implement",
    round: 1,
    actor: "script",
    startedAt: `2026-11-29T10:00:${String(partial.seq).padStart(2, "0")}Z`,
    ...partial,
  } as StepRecord;
}

function check(name: string, ok: boolean): CheckResult {
  return {
    name,
    ok,
    summary: ok ? "pass" : "fail",
    output: `$ ${name}`,
    fingerprint: `${name}-fingerprint`,
  };
}

function taskState(status: TaskStatus): TaskState {
  return {
    status,
    turns: 2,
    round: 1,
    launches: {},
    kind: "development",
    flow: "implement-review",
    phase: "implement",
  };
}

function taskFile(slug: string, title: string): TaskFile {
  return {
    slug,
    title,
    kind: "development",
    flow: "implement-review",
    deps: [],
    relatedIntentSlugs: [],
    revision: 0,
    source: "test",
    body: "body",
  };
}

const state: State = {
  goal: "active",
  iteration: 1,
  terminal: false,
  interrupted: false,
  tasks: { alpha: taskState("merged"), beta: taskState("running") },
  epics: {},
};

/** History for a `--since 3` window: seqs 1-2 predate it. */
function history(): StepRecord[] {
  return [
    rec({ seq: 1, step: "architect", actor: "agent" }),
    rec({
      seq: 2,
      slug: "alpha",
      actor: "agent",
      outcome: {
        ending: { ending: "integrate" },
        summary: "built",
        concerns: [],
        forward: [],
      },
    }),
    rec({
      seq: 3,
      slug: "alpha",
      step: "checks",
      ok: false,
      checks: [check("typecheck", true), check("tests", false)],
      endedAt: "2026-11-29T10:00:03Z",
    }),
    rec({
      seq: 4,
      slug: "alpha",
      step: "checks",
      ok: true,
      checks: [check("typecheck", true), check("tests", true)],
      endedAt: "2026-11-29T10:00:04Z",
    }),
    rec({
      seq: 5,
      slug: "beta",
      actor: "agent",
      outcome: {
        ending: { ending: "integrate" },
        summary: "built",
        concerns: [
          { kind: "risk", text: "flaky gate" },
          {
            kind: "risk",
            text: "immaterial",
            dismiss: "immaterial",
          },
        ],
        forward: [],
      },
    }),
    rec({
      seq: 6,
      slug: "alpha",
      step: "qa",
      actor: "agent",
      launchKind: "qa-finding",
      outcome: {
        ending: { ending: "integrate" },
        summary: "two findings",
        concerns: [],
        forward: [],
        qa: { verdict: "changes", findings: ["hole in fence", "second"] },
      } as StepRecord["outcome"],
    }),
    rec({
      seq: 7,
      slug: "alpha",
      round: 2,
      actor: "agent",
      outcome: {
        ending: { ending: "integrate" },
        summary: "fixed",
        concerns: [],
        forward: [],
      },
    }),
    rec({
      seq: 8,
      slug: "beta",
      step: "merge",
      ok: true,
      commit: "abc1234def",
      endedAt: "2026-11-29T10:00:08Z",
    }),
    rec({
      seq: 9,
      slug: "gamma",
      step: "base-advance",
      ok: true,
      endedAt: "2026-11-29T10:00:09Z",
    }),
    rec({
      seq: 10,
      slug: "delta",
      step: "park",
      ok: true,
      cause: { kind: "gates", detail: "tests" } satisfies Cause,
      endedAt: "2026-11-29T10:00:10Z",
    }),
    rec({
      seq: 11,
      slug: "epsilon",
      step: "finish",
      ok: true,
      endedAt: "2026-11-29T10:00:11Z",
    }),
    rec({
      seq: 12,
      slug: "zeta",
      step: "cancel",
      ok: true,
      endedAt: "2026-11-29T10:00:12Z",
    }),
    rec({
      seq: 13,
      slug: "alpha",
      step: "debt",
      actor: "agent",
      outcome: {
        status: "done",
        summary: "unmet done-when kept",
        concerns: [
          {
            kind: "debt",
            text: "debt text",
            evidence: "file.ts:1",
          },
        ],
        forward: [],
      },
    }),
    rec({
      seq: 14,
      slug: "beta",
      step: "qa",
      actor: "agent",
      outcome: {
        ending: { ending: "integrate" },
        summary: "one finding",
        concerns: [],
        forward: [],
        qa: { verdict: "changes", findings: ["gap"] },
      } as StepRecord["outcome"],
    }),
  ];
}

describe("record-window", () => {
  it("parses a seq bound with or without leading zeroes", () => {
    expect(parseSinceBound("02750")).toEqual({ kind: "seq", seq: 2750 });
    expect(parseSinceBound("2750")).toEqual({ kind: "seq", seq: 2750 });
  });

  it("parses an ISO timestamp bound and refuses anything else", () => {
    const bound = parseSinceBound("2026-11-29T18:00:00Z");
    expect(bound.kind).toBe("time");
    expect(() => parseSinceBound("next friday")).toThrow("--since");
  });

  it("keeps the bound record inside the window", () => {
    const records = history();
    expect(
      windowRecords(records, { kind: "seq", seq: 3 }).map((r) => r.seq),
    ).toEqual([3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14]);
    expect(
      windowRecords(records, {
        kind: "time",
        at: Date.parse("2026-11-29T10:00:05Z"),
      }).map((r) => r.seq),
    ).toEqual([5, 6, 7, 8, 9, 10, 11, 12, 13, 14]);
  });

  it("walks concerns without dismissal marks, positions kept", () => {
    const concerns = deliveredConcerns(history());
    expect(concerns.map((c) => c.concern.text)).toEqual([
      "flaky gate",
      "debt text",
    ]);
    expect(concerns[0]).toMatchObject({ index: 0 });
    expect(concerns[1]?.record.seq).toBe(13);
  });

  it("finds each slug's earliest record", () => {
    const first = firstBySlug(history());
    expect(first.get("alpha")?.seq).toBe(2);
    expect(first.get("beta")?.seq).toBe(5);
    expect(first.has("architect")).toBe(false);
  });

  it("inWindow compares seqs and instants", () => {
    const record = rec({ seq: 3 });
    expect(inWindow(record, { kind: "seq", seq: 3 })).toBe(true);
    expect(inWindow(record, { kind: "seq", seq: 4 })).toBe(false);
    expect(
      inWindow(record, { kind: "time", at: Date.parse(record.startedAt) }),
    ).toBe(true);
  });
});

describe("collectSince", () => {
  const report = collectSince({
    goal: "demo",
    since: "3",
    bound: { kind: "seq", seq: 3 },
    tasks: [taskFile("alpha", "Alpha task"), taskFile("beta", "Beta task")],
    records: history(),
    state,
  });

  it("reports the window bounds and count", () => {
    expect(report.window).toEqual({ from: 3, to: 14, count: 12 });
    expect(report.boundKind).toBe("seq");
  });

  it("lists slugs first touched inside the window with title and state", () => {
    expect(report.tasksTouched.map((task) => task.slug)).toEqual([
      "beta",
      "gamma",
      "delta",
      "epsilon",
      "zeta",
    ]);
    expect(report.tasksTouched[0]).toMatchObject({
      title: "Beta task",
      state: "running",
    });
    expect(report.tasksTouched[0]?.first.seq).toBe(5);
    // No task file and no state: the slug stands in for the title.
    expect(report.tasksTouched[1]).toMatchObject({
      slug: "gamma",
      title: "gamma",
      state: "unknown",
    });
  });

  it("lists concerns with their records, debt flagged", () => {
    expect(report.concerns).toHaveLength(2);
    expect(report.concerns[0]).toMatchObject({
      kind: "risk",
      step: "implement",
      slug: "beta",
      debtRecord: false,
    });
    expect(report.concerns[0]?.record.seq).toBe(5);
    expect(report.concerns[1]).toMatchObject({
      kind: "debt",
      debtRecord: true,
      evidence: "file.ts:1",
    });
  });

  it("lists debt records with their debt count", () => {
    expect(report.debtRecords).toHaveLength(1);
    expect(report.debtRecords[0]).toMatchObject({
      slug: "alpha",
      debts: 1,
      summary: "unmet done-when kept",
    });
  });

  it("attributes an r2 implement round to the prior QA findings", () => {
    expect(report.rework.implementRounds).toHaveLength(1);
    expect(report.rework.implementRounds[0]).toMatchObject({
      slug: "alpha",
      round: 2,
      cause: "qa 00006: 2 finding(s)",
    });
    expect(report.rework.implementRounds[0]?.record.seq).toBe(7);
    expect(report.rework.implementRounds[0]?.prior?.seq).toBe(6);
  });

  it("counts stored and derived QA findings", () => {
    expect(
      report.rework.qaRelaunches.map((relaunch) => relaunch.record.seq),
    ).toEqual([6, 14]);
    expect(report.rework.qaRelaunches[0]).toMatchObject({
      slug: "alpha",
      findings: 2,
      firstFinding: "hole in fence",
    });
  });

  it("pairs a red checks run with its green rerun", () => {
    expect(report.rework.failedThenGreen).toHaveLength(1);
    expect(report.rework.failedThenGreen[0]).toMatchObject({
      slug: "alpha",
      step: "checks",
      failedGates: ["tests"],
    });
    expect(report.rework.failedThenGreen[0]?.failed.seq).toBe(3);
    expect(report.rework.failedThenGreen[0]?.green.seq).toBe(4);
  });

  it("names the merges that moved the head before an advance", () => {
    expect(report.rework.baseAdvances).toHaveLength(1);
    expect(report.rework.baseAdvances[0]).toMatchObject({
      slug: "gamma",
      merges: [8],
    });
  });

  it("groups merges, parks, finishes and cancels", () => {
    expect(report.landings.merges.map((row) => row.record.seq)).toEqual([8]);
    expect(report.landings.merges[0]).toMatchObject({
      slug: "beta",
      ok: true,
      commit: "abc1234def",
    });
    expect(report.landings.parks[0]).toMatchObject({
      slug: "delta",
      cause: { kind: "gates", detail: "tests" },
    });
    expect(report.landings.finishes.map((row) => row.slug)).toEqual([
      "epsilon",
    ]);
    expect(report.landings.cancels.map((row) => row.slug)).toEqual(["zeta"]);
  });

  it("serializes to JSON and back", () => {
    expect(JSON.parse(JSON.stringify(report))).toEqual(report);
  });

  it("renders an empty window as no records", () => {
    const empty = collectSince({
      goal: "demo",
      since: "99",
      bound: { kind: "seq", seq: 99 },
      tasks: [],
      records: history(),
      state,
    });
    expect(empty.window).toEqual({ from: 0, to: 0, count: 0 });
    expect(renderSince(empty)).toContain("no records");
  });
});

describe("renderSince", () => {
  const text = renderSince(
    collectSince({
      goal: "demo",
      since: "3",
      bound: { kind: "seq", seq: 3 },
      tasks: [taskFile("alpha", "Alpha task"), taskFile("beta", "Beta task")],
      records: history(),
      state,
    }),
  );

  it("prints every section with its rows", () => {
    for (const section of [
      "goal demo since 3: 12 record(s), 00003..00014",
      "tasks first touched (5):",
      "beta — Beta task [first 00005 implement] state=running",
      "concerns raised (2):",
      "00005 risk beta/implement: flaky gate",
      "debt recorded (1):",
      "00013 alpha: 1 debt(s)",
      "implement rounds r2+ (1):",
      "00007 alpha r2: qa 00006: 2 finding(s)",
      "qa findings (2):",
      "00006 alpha: 2 finding(s) — hole in fence",
      "failed-then-green (1):",
      "alpha checks: 00003 gates red: tests -> 00004 green",
      "base advances (1):",
      "00009 gamma: after merges 00008",
      "merges (1):",
      "00008 beta ok abc1234",
      "parks (1):",
      "00010 delta cause=gates: tests",
      "finishes (1):",
      "cancels (1):",
    ]) {
      expect(text).toContain(section);
    }
  });
});
