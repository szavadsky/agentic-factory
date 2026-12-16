import { describe, expect, it, setDefaultTimeout } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { makeTmp, removeTree } from "../helpers/tmp.js";
import type { Usage } from "../../src/harness/types.js";
import { derive } from "../../src/kernel/derive.js";
import {
  buildStatus,
  readStatus,
  STATUS_REL_PATH,
  writeStatus,
} from "../../src/kernel/status.js";
import { statusAccounting } from "../../src/kernel/status-accounting.js";
import { createFolderStore } from "../../src/kernel/store.js";
import { writeIterationSummary } from "../../src/kernel/summary.js";
import type { RecordStart, StepRecord } from "../../src/kernel/types.js";
import { rec, script, task } from "./helpers.js";
import { offlinePrices } from "../helpers/price-source.js";
import { usageCosting } from "../helpers/usage.js";

if (process.platform === "win32") setDefaultTimeout(120_000);

const AGENT: RecordStart = {
  iteration: 1,
  step: "implement",
  round: 1,
  actor: "agent",
  alias: "implementer",
  model: { id: "fake" },
};

const SCRIPT: RecordStart = {
  ...AGENT,
  actor: "script",
  alias: undefined,
  model: undefined,
};

/** Tokens with no harness price: the table, or nothing, supplies the figure. */
const SILENT: Usage = {
  in: 1_000_000,
  cacheRead: 0,
  cacheWrite5m: 0,
  cacheWrite1h: 0,
  out: 0,
  reasoningOut: 0,
};

/**
 * Five agent turns covering the legs: silent turns the table estimates, one the
 * harness priced, and turns neither source can price, including a role whose
 * group mixes an estimate with an unpriced turn.
 */
async function writeSplitCostGoal(
  store: ReturnType<typeof createFolderStore>,
): Promise<void> {
  await store.ensureLayout();
  await store.writeTask(task("a"));
  await store.appendRecord(
    { ...AGENT, step: "architect", alias: "architect" },
    {
      usage: SILENT,
      outcome: {
        status: "done",
        summary: "planned",
        concerns: [],
        forward: [],
      },
    },
  );
  await store.appendRecord(
    { ...AGENT, slug: "a", step: "implement" },
    {
      usage: usageCosting(0.25, 0, 0),
      outcome: {
        status: "done",
        summary: "implemented",
        concerns: [],
        forward: [],
      },
    },
  );
  // The model's provider segment is the harness's, not the price row's: only
  // the normalized match can price this turn.
  await store.appendRecord(
    { ...AGENT, slug: "a", step: "review", model: { id: "other-host/fake" } },
    {
      usage: SILENT,
      outcome: {
        status: "done",
        verdict: "approve",
        summary: "reviewed",
        concerns: [],
        forward: [],
      },
    },
  );
  // The same role's second turn is unpriced, so its group figure is partial.
  await store.appendRecord(
    { ...AGENT, slug: "a", step: "review", model: { id: "mystery/model" } },
    {
      usage: SILENT,
      outcome: {
        status: "done",
        verdict: "approve",
        summary: "reviewed again",
        concerns: [],
        forward: [],
      },
    },
  );
  await store.appendRecord(
    { ...AGENT, slug: "a", step: "qa", model: { id: "mystery/model" } },
    {
      usage: SILENT,
      outcome: {
        status: "done",
        summary: "checked",
        concerns: [],
        forward: [],
      },
    },
  );
  await store.appendRecord(
    { ...SCRIPT, step: "merge", slug: "a" },
    { ok: true, commit: "abc123" },
  );
}

/** The snapshot keeps the reported, estimated and unpriced legs apart. */
function expectStatusLegs(status: ReturnType<typeof buildStatus>): void {
  // The harness total covers only the turn that reported one; the list
  // estimate prices the silent turns from the table, including the turn whose
  // harness id carries a provider segment the table does not.
  expect(status.cost.harnessCostUsd).toBeCloseTo(0.25, 10);
  expect(status.cost.listCostUsd).toBeCloseTo(8, 10);
  expect(status.cost.unpricedTurns).toBe(2);
  expect(status.cost.harnessCostPerMergedTask).toBeCloseTo(0.25, 10);
  expect(status.cost.listCostPerMergedTask).toBeCloseTo(8, 10);
  expect(status.cost.byRole.architect!.harnessCostUsd).toBeNull();
  expect(status.cost.byRole.architect!.listCostUsd).toBeCloseTo(4, 10);
  expect(status.cost.byRole.architect!.unpricedTurns).toBe(0);
  expect(status.cost.byRole.implementer!.harnessCostUsd).toBeCloseTo(0.25, 10);
  expect(status.cost.byRole.implementer!.listCostUsd).toBeNull();
  expect(status.cost.byRole.implementer!.unpricedTurns).toBe(0);
  expect(status.cost.byRole.reviewer!.harnessCostUsd).toBeNull();
  expect(status.cost.byRole.reviewer!.listCostUsd).toBeCloseTo(4, 10);
  expect(status.cost.byRole.reviewer!.unpricedTurns).toBe(1);
  expect(status.cost.byRole.qa!.harnessCostUsd).toBeNull();
  expect(status.cost.byRole.qa!.listCostUsd).toBeNull();
  expect(status.cost.byRole.qa!.unpricedTurns).toBe(1);
  expect(status.cost.byModel.fake!.harnessCostUsd).toBeCloseTo(0.25, 10);
  expect(status.cost.byModel.fake!.listCostUsd).toBeCloseTo(4, 10);
  expect(status.cost.byModel["other-host/fake"]!.harnessCostUsd).toBeNull();
  expect(status.cost.byModel["other-host/fake"]!.listCostUsd).toBeCloseTo(
    4,
    10,
  );
  expect(status.cost.byModel["mystery/model"]!.listCostUsd).toBeNull();
  expect(status.cost.byModel["mystery/model"]!.unpricedTurns).toBe(2);
}

/** The summary shows both priced columns and the count neither can price. */
function expectSummaryLegs(summary: string): void {
  expect(summary).toContain(
    "- harness-reported cost: $0.2500 (partial; 2 unpriced turns)",
  );
  expect(summary).toContain(
    "- list-price estimate: $8.0000 (partial; 2 unpriced turns)",
  );
  expect(summary).toContain("- unpriced turns: 2");
  expect(summary).toContain(
    "| role | turns | tokens | harness-reported | list-price estimate | unpriced | prompt bytes |",
  );
  // The reviewer group mixes an estimate with an unpriced turn: the figure is
  // marked partial beside the count, never rendered as a complete cost.
  expect(summary).toContain(
    "| reviewer | 2 | 2000000 | unknown | $4.0000 (partial) | 1 | 0 |",
  );
  // The alias group carries a reported figure and an estimate, both partial.
  expect(summary).toContain(
    "| implementer | 4 | 3000000 | $0.2500 (partial) | $4.0000 (partial) | 2 | 0 |",
  );
  expect(summary).toContain("| qa | 1 | 1000000 | unknown | unknown | 1 | 0 |");
}

/**
 * A sealed record on disk under an explicit directory name, bypassing the
 * append-only seq allocator so two records can share one seq.
 */
function writeSealedRecord(
  recordsDir: string,
  name: string,
  record: StepRecord,
): void {
  const dir = path.join(recordsDir, name);
  fs.mkdirSync(dir, { recursive: true });
  const { endedAt, ...started } = record;
  fs.writeFileSync(
    path.join(dir, "started.yaml"),
    JSON.stringify(started),
    "utf8",
  );
  fs.writeFileSync(
    path.join(dir, "end.yaml"),
    JSON.stringify({ endedAt }),
    "utf8",
  );
}

describe("status cost split", () => {
  it("separates reported, estimated and unpriced legs, totals included", async () => {
    const root = makeTmp("factory-status-cost-");
    const store = createFolderStore(path.join(root, "goal"), undefined, {});
    try {
      await writeSplitCostGoal(store);
      const tasks = await store.listTasks();
      const records = await store.listRecords();
      const prices = {
        fake: { input: 4, cachedInput: 0.2, output: 20, reasoning: 20 },
      };
      const status = buildStatus({
        goal: "demo",
        state: derive(tasks, records),
        tasks,
        records,
        updatedAt: "2026-01-02T03:04:05.000Z",
        prices,
      });
      expectStatusLegs(status);

      const rel = await writeIterationSummary(store, {
        iteration: 1,
        state: derive(tasks, records),
        records,
        status: "in-progress",
        prices,
      });
      expectSummaryLegs(fs.readFileSync(path.join(store.goalDir, rel), "utf8"));
    } finally {
      removeTree(root);
    }
  });
});

describe("incremental status accounting", () => {
  it("folds recorded history once and only folds records appended after", () => {
    const records = Array.from({ length: 1000 }, (_, i) =>
      rec(i + 1, {
        iteration: i + 1,
        usage: usageCosting(0.001, 10, 5),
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
      usage: usageCosting(0.25, 0, 0),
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
        usage: usageCosting(0.5, 1000, 200),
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

  it("folds one contribution per seq over duplicate-seq records", () => {
    const sealedA = rec(1, { iteration: 1, usage: usageCosting(0.5, 0, 0) });
    const sealedB = rec(1, { iteration: 1, usage: usageCosting(0.25, 0, 0) });
    const twins = statusAccounting([sealedA, sealedB]);
    expect(twins.view().work.turns).toBe(1);
    expect(twins.view().cost.harnessCostUsd).toBeCloseTo(0.5, 10);
    expect(twins.fold([sealedA, sealedB])).toBe(0);

    const open = rec(2, { iteration: 1, endedAt: undefined });
    const sealed = rec(2, { iteration: 1, usage: usageCosting(0.25, 0, 0) });
    const upgraded = statusAccounting([open, sealed]);
    expect(upgraded.view().work.turns).toBe(1);
    expect(upgraded.view().cost.harnessCostUsd).toBeCloseTo(0.25, 10);
    expect(upgraded.fold([open, sealed])).toBe(0);
  });

  it("converges when a sealed record is rewritten beside a duplicate seq", () => {
    const first = rec(1, { iteration: 1, usage: usageCosting(0.5, 0, 0) });
    const twin = rec(1, { iteration: 1, usage: usageCosting(0.25, 0, 0) });
    const other = rec(2, { iteration: 2, usage: usageCosting(0.125, 0, 0) });
    const account = statusAccounting([first, other]);

    const rewritten = { ...first, usage: usageCosting(1, 0, 0) };
    const records = [rewritten, twin, other];
    expect(account.fold(records)).toBe(2);
    expect(account.view().work.turns).toBe(2);
    expect(account.view().cost.harnessCostUsd).toBeCloseTo(1.125, 10);
    expect(account.fold(records)).toBe(0);
  });

  it("writes status over records whose seqs repeat, twice", async () => {
    const root = makeTmp("factory-status-duplicate-seq-");
    const store = createFolderStore(path.join(root, "goal"), undefined, {});
    try {
      await store.ensureLayout();
      await store.writeTask(task("a"));
      // Both twins bill the same, so the directory read order cannot pick the
      // cost: one contribution is 0.5, two would be 1.
      writeSealedRecord(
        store.recordsDir,
        "00001-i1-a-implement-r1",
        rec(1, { round: 1, usage: usageCosting(0.5, 0, 0) }),
      );
      writeSealedRecord(
        store.recordsDir,
        "00001-i1-a-implement-r2",
        rec(1, { round: 2, usage: usageCosting(0.5, 0, 0) }),
      );

      const source = {
        store,
        flows: {},
        priceSource: offlinePrices(root),
      };
      expect(await writeStatus(source)).toBe(STATUS_REL_PATH);
      const first = JSON.parse((await readStatus(store))!) as {
        work: { turns: number };
        cost: { harnessCostUsd: number };
      };
      expect(first.work.turns).toBe(1);
      expect(first.cost.harnessCostUsd).toBeCloseTo(0.5, 10);

      // The second write reuses the cached account and folds the same list.
      expect(await writeStatus(source)).toBe(STATUS_REL_PATH);
      const second = JSON.parse((await readStatus(store))!) as {
        work: { turns: number };
      };
      expect(second.work.turns).toBe(1);
    } finally {
      removeTree(root);
    }
  });
});
