import { describe, expect, it } from "bun:test";
import type { Usage } from "../../src/harness/types.js";
import { statusAccounting } from "../../src/kernel/status-accounting.js";
import { rec, script } from "./helpers.js";

function usage(costUsd: number, input: number, output: number): Usage {
  return {
    in: input,
    cacheRead: 0,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    out: output,
    reasoningOut: 0,
    costUsd,
  };
}

describe("incremental status accounting", () => {
  it("folds recorded history once and only folds records appended after", () => {
    const records = Array.from({ length: 1000 }, (_, i) =>
      rec(i + 1, {
        iteration: i + 1,
        usage: usage(0.001, 10, 5),
        edits: { files: 1, added: 2, removed: 1 },
      }),
    );
    const account = statusAccounting(records);
    expect(account.fold(records)).toBe(0);

    const before = account.view();
    expect(before.work.turns).toBe(1000);
    expect(before.cost.harnessCostUsd).toBeCloseTo(1, 10);

    const appended = rec(1001, {
      iteration: 1001,
      usage: usage(0.25, 0, 0),
      edits: { files: 1, added: 1, removed: 0 },
    });
    records.push(appended);
    expect(account.fold(records)).toBe(1);
    const after = account.view();
    expect(after.work.turns).toBe(1001);
    expect(after.work.edits).toBe(1001);
    expect(after.cost.harnessCostUsd).toBeCloseTo(1.25, 10);
  });

  it("folds a record when its end lands, not while it runs", () => {
    const open = rec(1, { endedAt: undefined });
    const account = statusAccounting([open]);
    expect(account.view().work.turns).toBe(0);
    const sealed = { ...open, endedAt: new Date(1000).toISOString() };
    expect(account.fold([open, sealed])).toBe(1);
    expect(account.view().work.turns).toBe(1);
  });

  it("credits a baseline only once an iteration record follows it", () => {
    const baseline = script(1, { iteration: 0, step: "baseline", testRuns: 4 });
    const trailing = script(3, {
      iteration: 0,
      step: "baseline-infra",
      testRuns: 5,
      startedAt: new Date(1500).toISOString(),
    });
    const first = rec(2, { iteration: 1 });
    const account = statusAccounting([baseline, first, trailing]);
    expect(account.view().work.testRuns).toBe(4);

    const next = rec(4, {
      iteration: 2,
      startedAt: new Date(1500).toISOString(),
      endedAt: new Date(2000).toISOString(),
    });
    expect(account.fold([baseline, first, trailing, next])).toBe(1);
    // The attribution claims a between-iteration baseline from both sides.
    expect(account.view().work.testRuns).toBe(14);
  });

  it("charges a reused gate once, in the run it reuses", () => {
    const records = [
      rec(1, { iteration: 1 }),
      script(2, { iteration: 1, step: "checks", testRuns: 2 }),
      script(3, {
        iteration: 2,
        step: "checks",
        testRuns: 0,
        wallMs: 0,
        reusedFrom: 2,
      }),
      rec(4, { iteration: 2 }),
    ];
    expect(statusAccounting(records).view().work.testRuns).toBe(2);

    const orphan = statusAccounting([
      rec(1, { iteration: 1 }),
      script(2, {
        iteration: 1,
        step: "checks",
        testRuns: 0,
        wallMs: 0,
        reusedFrom: 99,
      }),
    ]);
    expect(orphan.view().work.byRole.script).toBeUndefined();
  });

  it("projects cost and work by role and model the way status.json names them", () => {
    const records = [
      rec(1, {
        iteration: 1,
        usage: usage(0.5, 1000, 200),
        edits: { files: 2, added: 10, removed: 3 },
      }),
      script(2, { iteration: 1, step: "checks", testRuns: 2 }),
      script(3, { iteration: 1, step: "merge", slug: "a", ok: true }),
    ];
    const view = statusAccounting(records).view();
    expect(view.work).toEqual({
      turns: 1,
      edits: 2,
      addedLines: 10,
      removedLines: 3,
      testRuns: 2,
      byRole: {
        implementer: {
          turns: 1,
          edits: 2,
          addedLines: 10,
          removedLines: 3,
          testRuns: 0,
        },
        script: {
          turns: 0,
          edits: 0,
          addedLines: 0,
          removedLines: 0,
          testRuns: 2,
        },
      },
      byModel: {
        fake: {
          turns: 1,
          edits: 2,
          addedLines: 10,
          removedLines: 3,
          testRuns: 0,
        },
      },
    });
    expect(view.cost).toEqual({
      harnessCostUsd: 0.5,
      listCostUsd: null,
      unpricedTurns: 0,
      harnessCostPerMergedTask: 0.5,
      listCostPerMergedTask: null,
      byRole: {
        implementer: {
          turns: 1,
          tokens: 1200,
          harnessCostUsd: 0.5,
          listCostUsd: null,
          unpricedTurns: 0,
        },
        script: {
          turns: 0,
          tokens: 0,
          harnessCostUsd: null,
          listCostUsd: null,
          unpricedTurns: 0,
        },
      },
      byModel: {
        fake: {
          turns: 1,
          tokens: 1200,
          harnessCostUsd: 0.5,
          listCostUsd: null,
          unpricedTurns: 0,
        },
      },
    });
  });
});
