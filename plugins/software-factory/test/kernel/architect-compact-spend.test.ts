import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  FakeHarness,
  type FakeTurnHandler,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import type {
  CompactResult,
  SessionRef,
  TurnRequest,
  TurnResult,
  Usage,
} from "../../src/harness/types.js";
import { addUsage, zeroUsage } from "../../src/harness/usage.js";
import { ARCHITECT_COMPACT_STEP } from "../../src/kernel/architect-session.js";
import { runBoundary } from "../../src/kernel/boundary.js";
import { writeLaunchDigest } from "../../src/kernel/digest.js";
import { iterationSpend } from "../../src/kernel/dispatch-state.js";
import { launchSpend } from "../../src/kernel/launch-bounds.js";
import {
  DEFAULT_ROLE_BY_STEP,
  iterationMetrics,
} from "../../src/kernel/metrics.js";
import { loadPriceTable } from "../../src/kernel/openrouter.js";
import { compactSpend, type PriceTable } from "../../src/kernel/pricing.js";
import { statusAccounting } from "../../src/kernel/status-accounting.js";
import type { KernelRuntime, StepRecord } from "../../src/kernel/types.js";
import { simpleTask } from "./e2e-helpers.js";
import { rec, script } from "./helpers.js";
import { ALIASES, SHARED_REVIEW_FLOWS } from "./plan-review-fixtures.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  setupFlowRepo,
  whenTurn,
} from "./s2-helpers.js";
import { outcome } from "./test-env.js";

// The fake's compaction reads 8000 cached tokens and writes 400.
const PRICES: PriceTable = {
  "fake-architect": { input: 1, cachedInput: 0.1, output: 10, reasoning: 10 },
};
const PACK_ALIASES = {
  ...ALIASES,
  "pack-preparer": { harness: "fake", model: "fake-pack-prep" },
};
const COMPACT_COST = (8000 * 0.1 + 400 * 10) / 1_000_000;

/** A fake whose sessions keep a cumulative total, as the acpx harness does. */
class CumulativeFakeHarness extends FakeHarness {
  private readonly totals = new Map<string, Usage>();

  override async turn(req: TurnRequest): Promise<TurnResult> {
    const result = await super.turn(req);
    const id = result.session!.id;
    const total = addUsage(this.totals.get(id) ?? zeroUsage(), result.usage);
    this.totals.set(id, total);
    const baseline = req.session?.cumulativeUsage ?? zeroUsage();
    return {
      ...result,
      usage: {
        ...result.usage,
        in: total.in - baseline.in,
        cacheRead: total.cacheRead - baseline.cacheRead,
        out: total.out - baseline.out,
      },
      session: { ...result.session!, cumulativeUsage: total },
    };
  }

  override async compact(ref: SessionRef): Promise<CompactResult> {
    const compacted = await super.compact(ref);
    const total = addUsage(
      this.totals.get(ref.id) ?? zeroUsage(),
      compacted.usage!,
    );
    this.totals.set(ref.id, total);
    return {
      ...compacted,
      session: { ...compacted.session, cumulativeUsage: total },
    };
  }
}

/** Runs one consult that blocks right after the architect: before any sharing step. */
async function abortConsult(
  runtime: KernelRuntime,
  harness: FakeHarness,
  task: string,
  architectUsage: Partial<Usage>,
  onArchitect?: (req: TurnRequest) => void,
): Promise<void> {
  const planPath = path.join(runtime.store.goalDir, "plan.md");
  if (!fs.existsSync(planPath)) {
    fs.writeFileSync(planPath, "# Plan\n\n- alpha\n", "utf8");
  }
  // Only the PM writes task files: the boundary's post-turn guard blocks right
  // after the architect, before the sharing step runs.
  const blockAfterArchitect: FakeTurnHandler = (req, ctx) => {
    onArchitect?.(req);
    fs.appendFileSync(planPath, `\n## ${task}\n`, "utf8");
    fs.writeFileSync(
      path.join(runtime.store.goalDir, "tasks", `${task}.md`),
      simpleTask(task, `${task}.txt`),
      "utf8",
    );
    ctx.writeOutcome(outcome({ summary: "planned", decision: "continue" }));
    return fakeTurnResult(req, { usage: architectUsage, attempts: [] });
  };
  harness.script(blockAfterArchitect, {
    when: whenTurn({ step: "architect" }),
  });
  const result = await runBoundary(runtime, {
    relaunch: false,
    launchReason: "relaunch",
  });
  expect(result.decision).toBe("blocked");
}

function compactRecordOf(records: StepRecord[]): StepRecord {
  const found = records.filter((r) => r.step === ARCHITECT_COMPACT_STEP);
  expect(found).toHaveLength(1);
  return found[0]!;
}

describe("abort-path compaction spend", () => {
  it("counts the architect-compact record once in every cost consumer, without a turn", async () => {
    const { repo, goal } = setupFlowRepo({
      process: { architecture: { flows: SHARED_REVIEW_FLOWS } },
      aliases: PACK_ALIASES,
      priceTable: PRICES,
    });
    const harness = new FakeHarness({ id: "fake" });
    try {
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      await abortConsult(runtime, harness, "sneak", { in: 100, out: 50 });
      const all = await runtime.store.listRecords();
      const compact = compactRecordOf(all);
      const without = all.filter((r) => r !== compact);
      const iteration = compact.iteration;
      const prices = await loadPriceTable(runtime.priceSource);
      const priceIds = runtime.configs.run.priceIds;

      const spend = compactSpend(compact, prices, priceIds);
      expect(spend?.cost).toBeCloseTo(COMPACT_COST, 10);
      expect(spend?.usage).toMatchObject({ cacheRead: 8000, out: 400 });

      // Iteration and launch spend: the record adds the compaction's cost once.
      expect(iterationSpend(all, iteration, prices, priceIds)).toBeCloseTo(
        iterationSpend(without, iteration, prices, priceIds) + COMPACT_COST,
        10,
      );
      expect(launchSpend(all, 0, prices, priceIds)).toBeCloseTo(
        launchSpend(without, 0, prices, priceIds) + COMPACT_COST,
        10,
      );

      // Iteration metrics: usage and the architect role gain the spend; no
      // turn, unpriced turn or friction row appears.
      const metricsOf = (records: StepRecord[]) =>
        iterationMetrics(
          iteration,
          "in-progress",
          records,
          DEFAULT_ROLE_BY_STEP,
          0,
          prices,
          undefined,
        );
      const withMetrics = metricsOf(all);
      const withoutMetrics = metricsOf(without);
      expect(withMetrics.usage.costUsd ?? 0).toBeCloseTo(
        (withoutMetrics.usage.costUsd ?? 0) + COMPACT_COST,
        10,
      );
      expect(withMetrics.usage.cacheRead).toBe(
        withoutMetrics.usage.cacheRead + 8000,
      );
      expect(withMetrics.roles.architect!.usage.costUsd ?? 0).toBeCloseTo(
        (withoutMetrics.roles.architect!.usage.costUsd ?? 0) + COMPACT_COST,
        10,
      );
      expect(withMetrics.roles.architect!.usage.out).toBe(
        withoutMetrics.roles.architect!.usage.out + 400,
      );
      expect(withMetrics.architect.usage.out).toBe(
        withoutMetrics.architect.usage.out + 400,
      );
      expect(withMetrics.roles[ARCHITECT_COMPACT_STEP]).toBeUndefined();
      expect(withMetrics.turns).toBe(withoutMetrics.turns);
      expect(withMetrics.unpricedTurns).toBe(withoutMetrics.unpricedTurns);
      expect(withMetrics.roles.architect!.turns).toBe(
        withoutMetrics.roles.architect!.turns,
      );
      expect(withMetrics.roles.architect!.unpricedTurns).toBe(
        withoutMetrics.roles.architect!.unpricedTurns,
      );
      expect(withMetrics.architect.turns).toBe(withoutMetrics.architect.turns);
      expect(withMetrics.friction).toEqual(withoutMetrics.friction);

      // Status accounting: the same spend, charged to architect, no turn.
      const accountOf = (records: StepRecord[]) =>
        statusAccounting(records, { prices, priceIds }).view();
      const withStatus = accountOf(all);
      const withoutStatus = accountOf(without);
      expect(withStatus.cost.listCostUsd ?? 0).toBeCloseTo(
        (withoutStatus.cost.listCostUsd ?? 0) + COMPACT_COST,
        10,
      );
      expect(withStatus.cost.byRole.architect!.listCostUsd ?? 0).toBeCloseTo(
        (withoutStatus.cost.byRole.architect!.listCostUsd ?? 0) + COMPACT_COST,
        10,
      );
      expect(withStatus.cost.byRole[ARCHITECT_COMPACT_STEP]).toBeUndefined();
      expect(withStatus.cost.unpricedTurns).toBe(
        withoutStatus.cost.unpricedTurns,
      );
      expect(withStatus.work.turns).toBe(withoutStatus.work.turns);
      expect(withStatus.cost.byRole.architect!.turns).toBe(
        withoutStatus.cost.byRole.architect!.turns,
      );

      // The digest's cost by role: one spend-only row, no turn.
      const digestOf = async (records: StepRecord[]) => {
        const rel = await writeLaunchDigest(runtime, iteration + 1, records);
        return fs.readFileSync(path.join(runtime.store.goalDir, rel!), "utf8");
      };
      const withDigest = await digestOf(all);
      const withoutDigest = await digestOf(without);
      const spendRow = `| architect | - | 0 | 0 | 8000 | 400 | $${COMPACT_COST.toFixed(4)} |`;
      expect(withDigest).toContain(spendRow);
      expect(withoutDigest).not.toContain(spendRow);
      const turnsLine = (digest: string) => /- turns: \d+/.exec(digest)?.[0];
      expect(turnsLine(withDigest)).toBe(turnsLine(withoutDigest));
      const unpricedLine = (digest: string) =>
        /- cost: .*/.exec(digest)?.[0].replace(/\$[\d.]+/, "");
      expect(unpricedLine(withDigest)).toBe(unpricedLine(withoutDigest));
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("keeps the compaction tokens off the next resumed architect turn", async () => {
    const { repo, goal } = setupFlowRepo({
      process: { architecture: { flows: SHARED_REVIEW_FLOWS } },
      aliases: PACK_ALIASES,
      priceTable: PRICES,
    });
    const harness = new CumulativeFakeHarness({ id: "fake" });
    try {
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      await abortConsult(runtime, harness, "first", { in: 100, out: 50 });
      const compact = compactRecordOf(await runtime.store.listRecords());
      expect(compact.session?.compacted).toBe(true);
      expect(compact.session?.cumulativeUsage).toMatchObject({
        in: 100,
        cacheRead: 8000,
        out: 450,
      });

      let resumed: SessionRef | undefined;
      await abortConsult(
        runtime,
        harness,
        "second",
        { in: 7, out: 3 },
        (req) => {
          resumed = req.session;
        },
      );
      expect(resumed?.id).toBe(compact.session?.id);
      expect(resumed?.cumulativeUsage).toEqual(
        compact.session?.cumulativeUsage,
      );

      const architects = (await runtime.store.listRecords())
        .filter((r) => r.step === "architect")
        .sort((a, b) => a.seq - b.seq);
      expect(architects).toHaveLength(2);
      // Only the resumed prompt's increment: neither the compaction's 8000
      // cached tokens nor its 400 output tokens.
      expect(architects[1]!.usage).toMatchObject({
        in: 7,
        cacheRead: 0,
        out: 3,
      });
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("adds no spend, turn or row for a usage-less script record", async () => {
    const { repo, goal } = setupFlowRepo({
      aliases: PACK_ALIASES,
      priceTable: PRICES,
    });
    try {
      const runtime = await makeRuntime(repo, goal, {
        fake: new FakeHarness({ id: "fake" }),
      });
      const turn = rec(1, {
        iteration: 1,
        step: "implement",
        alias: "implementer",
        model: { id: "fake-architect" },
        usage: { ...zeroUsage(), in: 100, out: 50 },
      });
      // A session-end compaction that reported no tokens, on a model the price
      // table does not carry: a reader without the report guard would add a
      // phantom zero row and an unknown-cost figure.
      const usageLess = script(2, {
        iteration: 1,
        step: ARCHITECT_COMPACT_STEP,
        model: { id: "unpriced-model" },
        compactUsage: zeroUsage(),
      });
      const baseline = [turn];
      const records = [turn, usageLess];
      const prices = await loadPriceTable(runtime.priceSource);
      const priceIds = runtime.configs.run.priceIds;

      expect(compactSpend(usageLess, prices, priceIds)).toBeUndefined();
      expect(iterationSpend(records, 1, prices, priceIds)).toBeCloseTo(
        iterationSpend(baseline, 1, prices, priceIds),
        10,
      );
      expect(launchSpend(records, 0, prices, priceIds)).toBeCloseTo(
        launchSpend(baseline, 0, prices, priceIds),
        10,
      );

      const metricsOf = (all: StepRecord[]) =>
        iterationMetrics(
          1,
          "in-progress",
          all,
          DEFAULT_ROLE_BY_STEP,
          0,
          prices,
        );
      const withRecord = metricsOf(records);
      const withoutRecord = metricsOf(baseline);
      expect(withRecord.usage).toEqual(withoutRecord.usage);
      expect(withRecord.turns).toBe(withoutRecord.turns);
      expect(withRecord.unpricedTurns).toBe(withoutRecord.unpricedTurns);
      expect(withRecord.roles).toEqual(withoutRecord.roles);
      expect(withRecord.aliases).toEqual(withoutRecord.aliases);
      expect(withRecord.models).toEqual(withoutRecord.models);
      expect(withRecord.architect).toEqual(withoutRecord.architect);
      expect(withRecord.friction).toEqual(withoutRecord.friction);
      expect(withRecord.gateRuns).toBe(withoutRecord.gateRuns);
      expect(withRecord.testRuns).toBe(withoutRecord.testRuns);

      const accountOf = (all: StepRecord[]) =>
        statusAccounting(all, { prices, priceIds }).view();
      expect(accountOf(records)).toEqual(accountOf(baseline));

      const digestOf = async (all: StepRecord[]) => {
        const rel = await writeLaunchDigest(runtime, 2, all);
        return fs.readFileSync(path.join(runtime.store.goalDir, rel!), "utf8");
      };
      const facts = (digest: string) =>
        digest.slice(digest.indexOf("## Cost and turns by role"));
      expect(facts(await digestOf(records))).toBe(
        facts(await digestOf(baseline)),
      );
    } finally {
      cleanupFlowRepo(repo);
    }
  });
});
