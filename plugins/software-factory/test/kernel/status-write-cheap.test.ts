import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import yaml from "yaml";
import { removeTreeSync } from "../../src/core/fs-retry.js";
import type { PriceSource } from "../../src/kernel/openrouter.js";
import { writePriceCache } from "../../src/kernel/openrouter.js";
import type { StatusDocument } from "../../src/kernel/status.js";
import { readStatus, writeStatus } from "../../src/kernel/status.js";
import { createFolderStore, recordDirName } from "../../src/kernel/store.js";
import type { RecordEnd, RecordStart } from "../../src/kernel/types.js";
import { usageCosting } from "../helpers/usage.js";

const STEPS: ReadonlyArray<[string, string]> = [
  ["implement", "implementer"],
  ["qa", "qa"],
  ["review", "reviewer"],
  ["merge", "steward"],
];

/** Writes one sealed record the way the store lays it out, without the I/O of a live turn. */
function writeSealedRecord(
  store: ReturnType<typeof createFolderStore>,
  seq: number,
  meta: RecordStart,
  end: RecordEnd,
): void {
  const dir = path.join(store.recordsDir, recordDirName(seq, meta));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "started.yaml"),
    yaml.stringify({
      ...meta,
      seq,
      startedAt: new Date(1000 * seq).toISOString(),
    }),
  );
  fs.writeFileSync(
    path.join(dir, "end.yaml"),
    yaml.stringify({
      ...end,
      endedAt: new Date(1000 * seq + 500).toISOString(),
    }),
  );
}

/**
 * A goal with 1,000 sealed agent records, one per iteration, plus two
 * pre-flight baselines: the shape that made a from-scratch derive quadratic.
 */
async function thousandRecordGoal(): Promise<{
  root: string;
  store: ReturnType<typeof createFolderStore>;
}> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "factory-status-cheap-"));
  const store = createFolderStore(path.join(root, "goal"), undefined, {});
  await store.ensureLayout();
  writeSealedRecord(
    store,
    1,
    { iteration: 0, step: "baseline", round: 1, actor: "script" },
    { testRuns: 2 },
  );
  writeSealedRecord(
    store,
    2,
    { iteration: 0, step: "baseline-infra", round: 1, actor: "script" },
    { testRuns: 1 },
  );
  for (let i = 0; i < 1000; i += 1) {
    const [step, alias] = STEPS[i % STEPS.length]!;
    writeSealedRecord(
      store,
      i + 3,
      {
        iteration: i + 1,
        step,
        round: 1,
        actor: "agent",
        alias,
        model: { id: "fake" },
      },
      {
        usage: usageCosting(0.001, 10, 5),
        edits: { files: 1, added: 2, removed: 1 },
        ...(step === "merge" ? { ok: true } : {}),
      },
    );
  }
  return { root, store };
}

function hangingPrices(root: string): {
  source: PriceSource;
  calls: () => number;
} {
  let fetches = 0;
  return {
    source: {
      cachePath: path.join(root, "prices.json"),
      fetchModels: () => {
        fetches += 1;
        return new Promise(() => {});
      },
    },
    calls: () => fetches,
  };
}

async function storedStatus(
  store: ReturnType<typeof createFolderStore>,
): Promise<StatusDocument> {
  const text = await readStatus(store);
  if (text === null) throw new Error("status.json was not written");
  return JSON.parse(text) as StatusDocument;
}

describe("cheap status writes", () => {
  it("bounds a write over 1,000 records, folds later records, and never awaits offline prices", async () => {
    const { root, store } = await thousandRecordGoal();
    try {
      const prices = hangingPrices(root);
      // A from-scratch or network-bound write would blow this hang guard.
      const wrote = await Promise.race([
        writeStatus({ store, flows: {}, priceSource: prices.source }).then(
          () => true,
        ),
        new Promise<boolean>((resolve) =>
          setTimeout(() => resolve(false), 120_000),
        ),
      ]);
      expect(wrote).toBe(true);
      // Status reads the price cache; it never reaches the source.
      expect(prices.calls()).toBe(0);

      const first = await storedStatus(store);
      expect(first.work.turns).toBe(1000);
      expect(first.work.edits).toBe(1000);
      expect(first.work.testRuns).toBe(3);
      expect(first.cost.harnessCostUsd).toBeCloseTo(1, 10);
      expect(first.cost.listCostUsd).toBeNull();
      expect(first.cost.harnessCostPerMergedTask).toBeCloseTo(1 / 250, 10);

      await store.appendRecord(
        {
          iteration: 1001,
          step: "implement",
          round: 1,
          actor: "agent",
          alias: "implementer",
          model: { id: "fake" },
        },
        {
          usage: usageCosting(0.25, 0, 0),
          edits: { files: 1, added: 1, removed: 0 },
        },
      );
      await writeStatus({ store, flows: {}, priceSource: prices.source });
      const second = await storedStatus(store);
      expect(second.work.turns).toBe(1001);
      expect(second.cost.harnessCostUsd).toBeCloseTo(1.25, 10);
      // The pre-flight baselines were folded once, not once per write.
      expect(second.work.testRuns).toBe(3);
      expect(second.cost.harnessCostPerMergedTask).toBeCloseTo(1.25 / 250, 10);
      expect(prices.calls()).toBe(0);
    } finally {
      removeTreeSync(root);
    }
  });

  it("still prices status from the cache when the source is offline", async () => {
    const root = fs.mkdtempSync(
      path.join(os.tmpdir(), "factory-status-cache-"),
    );
    try {
      const store = createFolderStore(path.join(root, "goal"), undefined, {});
      await store.ensureLayout();
      const prices = hangingPrices(root);
      writePriceCache(prices.source.cachePath!, {
        "vendor/mini-flash": {
          input: 0.0507,
          cachedInput: 0.001,
          output: 0.2028,
          reasoning: 0.2028,
        },
      });
      writeSealedRecord(
        store,
        1,
        {
          iteration: 1,
          step: "implement",
          round: 1,
          actor: "agent",
          alias: "implementer",
          model: { id: "vendor/mini-flash" },
        },
        {
          usage: {
            ...usageCosting(0, 1_000_000, 0),
            costUsd: 0,
          },
        },
      );
      await writeStatus({ store, flows: {}, priceSource: prices.source });
      const stored = await storedStatus(store);
      expect(stored.cost.listCostUsd).toBeCloseTo(0.0507, 10);
      expect(stored.cost.unpricedTurns).toBe(0);
      expect(prices.calls()).toBe(0);
    } finally {
      removeTreeSync(root);
    }
  });

  it("counts iteration-zero agent turns in status.json cost and work", async () => {
    const root = fs.mkdtempSync(
      path.join(os.tmpdir(), "factory-status-iter0-"),
    );
    try {
      const store = createFolderStore(path.join(root, "goal"), undefined, {});
      await store.ensureLayout();
      writeSealedRecord(
        store,
        1,
        {
          iteration: 0,
          step: "report",
          round: 1,
          actor: "agent",
          alias: "pm",
          model: { id: "fake" },
        },
        {
          usage: usageCosting(0.5, 1000, 200),
          edits: { files: 1, added: 3, removed: 1 },
        },
      );
      writeSealedRecord(
        store,
        2,
        {
          iteration: 0,
          step: "tester",
          round: 1,
          actor: "agent",
          alias: "pm",
          model: { id: "fake" },
        },
        {
          usage: usageCosting(0.25, 500, 100),
        },
      );
      writeSealedRecord(
        store,
        3,
        { iteration: 0, step: "baseline", round: 1, actor: "script" },
        { testRuns: 2 },
      );
      await writeStatus({
        store,
        flows: {},
        priceSource: hangingPrices(root).source,
      });
      const stored = await storedStatus(store);
      expect(stored.cost.harnessCostUsd).toBeCloseTo(0.75, 10);
      expect(stored.cost.byRole.report).toEqual({
        turns: 1,
        tokens: 1200,
        harnessCostUsd: 0.5,
        listCostUsd: null,
        unpricedTurns: 0,
      });
      expect(stored.cost.byRole.tester?.harnessCostUsd).toBeCloseTo(0.25, 10);
      expect(stored.work.turns).toBe(2);
      expect(stored.work.edits).toBe(1);
      expect(stored.work.byRole.report).toEqual({
        turns: 1,
        edits: 1,
        addedLines: 3,
        removedLines: 1,
        testRuns: 0,
      });
      expect(stored.work.byRole.tester?.turns).toBe(1);

      await store.appendRecord(
        {
          iteration: 0,
          step: "report",
          round: 1,
          actor: "agent",
          alias: "pm",
          model: { id: "fake" },
        },
        {
          ok: true,
          usage: usageCosting(0.5, 100, 20),
        },
      );
      await writeStatus({
        store,
        flows: {},
        priceSource: hangingPrices(root).source,
      });
      const second = await storedStatus(store);
      expect(second.work.turns).toBe(3);
      expect(second.cost.harnessCostUsd).toBeCloseTo(1.25, 10);
      expect(second.cost.byRole.report?.turns).toBe(2);
    } finally {
      removeTreeSync(root);
    }
  });
});
