/** The status snapshot's cost and work, folded from records as they arrive. */

import type { Usage } from "../harness/types.js";
import { addUsage, zeroUsage } from "../harness/usage.js";
import {
  costPerTask,
  DEFAULT_ROLE_BY_STEP,
  deriveLaunchKind,
  emptyGroup,
  isGateRecord,
  recordCompactSpend,
  recordGroups,
  recordModels,
} from "./metrics.js";
import type {
  AliasMetrics,
  GroupMetrics,
  ModelMetrics,
  RoleMetrics,
} from "./metrics.js";
import { compactSpend, pricedRecord } from "./pricing.js";
import type { PriceTable } from "./pricing.js";
import type { StatusAccountingInput } from "./status-accounting-types.js";
import type { StatusAccount, StatusCost, StatusWork } from "./status-types.js";
import { logger } from "../core/logger.js";
import type { StepRecord } from "./types.js";

/** The sums one goal's agent turns and gate runs accumulate into. */
interface Aggregates {
  usage: Usage;
  turns: number;
  unpricedTurns: number;
  edits: number;
  addedLines: number;
  removedLines: number;
  merged: number;
  roles: Record<string, RoleMetrics>;
  aliases: Record<string, AliasMetrics>;
  models: Record<string, ModelMetrics>;
}

/** One iteration's record span, from the records that carry it. */
interface IterationSpan {
  firstSeq: number;
  lastSeq: number;
  /** Latest ended/started time; -Infinity when no record carried one. */
  lastAt: number;
}

/** A pre-flight gate record, attributed when views read the account. */
interface BaselineRecord {
  seq: number;
  runs: number;
  startedAt: number;
}

function emptyAggregates(): Aggregates {
  return {
    usage: zeroUsage(),
    turns: 0,
    unpricedTurns: 0,
    edits: 0,
    addedLines: 0,
    removedLines: 0,
    merged: 0,
    roles: {},
    aliases: {},
    models: {},
  };
}

function costByName(
  groups: Record<string, GroupMetrics>,
): Record<string, StatusCost> {
  return Object.fromEntries(
    Object.keys(groups)
      .sort()
      .map((name) => {
        const entry = groups[name]!;
        return [
          name,
          {
            turns: entry.turns,
            tokens: entry.tokens,
            harnessCostUsd: entry.usage.harnessCostUsd ?? null,
            listCostUsd: entry.usage.listCostUsd ?? null,
            unpricedTurns: entry.unpricedTurns,
          },
        ];
      }),
  );
}

function workByName(
  groups: Record<string, GroupMetrics>,
): Record<string, StatusWork> {
  return Object.fromEntries(
    Object.keys(groups)
      .sort()
      .map((name) => {
        const entry = groups[name]!;
        return [
          name,
          {
            turns: entry.turns,
            edits: entry.edits,
            addedLines: entry.addedLines,
            removedLines: entry.removedLines,
            testRuns: entry.testRuns,
          },
        ];
      }),
  );
}

/** A gate's test runs: its own count, else one per check it lists. */
function runsOf(rec: StepRecord): number {
  return rec.testRuns ?? rec.checks?.length ?? 0;
}

function isPreflightBaseline(rec: StepRecord): boolean {
  return rec.step === "baseline" || rec.step === "baseline-infra";
}

/**
 * The cost and work figures status.json carries, folded once per new record.
 *
 * Records are append-only: a sealed record never changes, so a status write
 * after a turn folds only the records appended since the previous write. Gate
 * runs are the exception the metric attribution makes expensive: a pre-flight
 * baseline belongs to the iterations whose seq range admits it, so those few
 * records are re-attributed when a view reads the account.
 */
export class StatusAccounting {
  private readonly prices: PriceTable;
  private readonly priceIds: Record<string, string> | undefined;
  private readonly effortLevels: readonly string[] | undefined;
  private readonly roleByStep: Record<string, string>;
  private aggregates: Aggregates = emptyAggregates();
  /** Sealed records already folded, by seq; identity detects a kernel rewrite. */
  private readonly seen = new Map<number, StepRecord>();
  /** Per positive iteration: its seq span and latest record time. */
  private readonly spans = new Map<number, IterationSpan>();
  /** Pre-flight gate runs, attributed to the iterations that claim them. */
  private readonly baselines: BaselineRecord[] = [];
  private directTestRuns = 0;
  private directGate = false;

  constructor(input: StatusAccountingInput = {}) {
    this.prices = input.prices ?? {};
    this.priceIds = input.priceIds;
    this.effortLevels = input.effortLevels;
    this.roleByStep = { ...DEFAULT_ROLE_BY_STEP, ...(input.roleByStep ?? {}) };
  }

  /**
   * Folds records not folded before; returns how many records this call added.
   * An unsealed record contributes nothing yet, so sealing it folds it then.
   */
  fold(records: readonly StepRecord[]): number {
    let folded = 0;
    // One contribution per seq per pass: a duplicate seq (two record dirs
    // sharing a seq after a header leak) folds one and skips the rest
    // instead of ping-ponging fold<->rebuild until the stack blows. An
    // unsealed record upgrades to its sealed twin: the end landing later in
    // the same pass still counts.
    const pass = new Map<number, boolean>();
    for (const rec of records) {
      const passSealed = pass.get(rec.seq);
      if (passSealed !== undefined) {
        if (passSealed || rec.endedAt === undefined) {
          logger.warn(
            `[factory] status fold: duplicate seq ${rec.seq} (${rec.step}); folding one only`,
          );
          continue;
        }
        pass.set(rec.seq, true);
      } else {
        pass.set(rec.seq, rec.endedAt !== undefined);
      }
      const known = this.seen.get(rec.seq);
      if (known !== undefined) {
        // A sealed record was rewritten: its old contribution is gone.
        if (known !== rec) return this.rebuild(records);
        continue;
      }
      this.apply(rec);
      if (rec.endedAt !== undefined) {
        this.seen.set(rec.seq, rec);
        folded += 1;
      }
    }
    return folded;
  }

  /** The account status.json writes; stable after `fold` returns. */
  view(): StatusAccount {
    const totals = this.aggregates;
    const baselines = this.baselineTotals();
    const testRuns = this.directTestRuns + baselines.runs;
    // A gate is the script's work, so its runs join the script row even though
    // no agent turn carries them.
    if (this.directGate || baselines.counted > 0) {
      const script = totals.roles.script ?? { role: "script", ...emptyGroup() };
      script.testRuns = testRuns;
      totals.roles.script = script;
    }
    return {
      cost: {
        harnessCostUsd: totals.usage.harnessCostUsd ?? null,
        listCostUsd: totals.usage.listCostUsd ?? null,
        unpricedTurns: totals.unpricedTurns,
        harnessCostPerMergedTask: costPerTask(
          totals.merged,
          totals.usage.harnessCostUsd,
        ),
        listCostPerMergedTask: costPerTask(
          totals.merged,
          totals.usage.listCostUsd,
        ),
        byRole: costByName(totals.roles),
        byModel: costByName(totals.models),
      },
      work: {
        turns: totals.turns,
        edits: totals.edits,
        addedLines: totals.addedLines,
        removedLines: totals.removedLines,
        testRuns,
        byRole: workByName(totals.roles),
        byModel: workByName(totals.models),
      },
    };
  }

  private rebuild(records: readonly StepRecord[]): number {
    this.aggregates = emptyAggregates();
    this.seen.clear();
    this.spans.clear();
    this.baselines.length = 0;
    this.directTestRuns = 0;
    this.directGate = false;
    // Inline single pass, never a recursive fold call: rebuild always
    // converges, even when two record objects share one seq.
    let folded = 0;
    const pass = new Map<number, boolean>();
    for (const rec of records) {
      const passSealed = pass.get(rec.seq);
      if (passSealed !== undefined) {
        if (passSealed || rec.endedAt === undefined) {
          logger.warn(
            `[factory] status fold: duplicate seq ${rec.seq} (${rec.step}); folding one only`,
          );
          continue;
        }
        pass.set(rec.seq, true);
      } else {
        pass.set(rec.seq, rec.endedAt !== undefined);
      }
      this.apply(rec);
      if (rec.endedAt !== undefined) {
        this.seen.set(rec.seq, rec);
        folded += 1;
      }
    }
    return folded;
  }

  private apply(rec: StepRecord): void {
    if (rec.iteration > 0) {
      this.noteSpan(rec);
      if (rec.endedAt === undefined) return;
      // The goal's merged count comes from the records, not the task files.
      if (rec.step === "merge" && rec.ok === true) this.aggregates.merged += 1;
      if (isGateRecord(rec) && rec.reusedFrom === undefined) {
        this.directGate = true;
        this.directTestRuns += runsOf(rec);
      }
      if (rec.actor === "agent") this.addTurn(rec);
      else this.addCompactSpend(rec);
      return;
    }
    if (rec.endedAt === undefined) return;
    if (
      rec.iteration === 0 &&
      rec.actor === "script" &&
      isPreflightBaseline(rec) &&
      rec.reusedFrom === undefined
    ) {
      this.baselines.push({
        seq: rec.seq,
        runs: runsOf(rec),
        startedAt: Date.parse(rec.startedAt),
      });
    }
  }

  private noteSpan(rec: StepRecord): void {
    const at = Date.parse(rec.endedAt ?? rec.startedAt);
    const span = this.spans.get(rec.iteration);
    if (span === undefined) {
      this.spans.set(rec.iteration, {
        firstSeq: rec.seq,
        lastSeq: rec.seq,
        lastAt: Number.isFinite(at) ? at : Number.NEGATIVE_INFINITY,
      });
      return;
    }
    span.firstSeq = Math.min(span.firstSeq, rec.seq);
    span.lastSeq = Math.max(span.lastSeq, rec.seq);
    if (Number.isFinite(at)) span.lastAt = Math.max(span.lastAt, at);
  }

  /**
   * Test runs the metric attribution gives the baselines: a baseline before an
   * iteration's first record is claimed by the iteration before it and by the
   * next one when that one has no later record to bound it — the same rule
   * `launchBaselines` applies per iteration.
   */
  private baselineTotals(): { runs: number; counted: number } {
    const numbers = [...this.spans.keys()].sort((a, b) => a - b);
    const previousLast = new Array<number>(numbers.length);
    let previous = 0;
    for (let i = 0; i < numbers.length; i += 1) {
      previousLast[i] = previous;
      previous = Math.max(previous, this.spans.get(numbers[i]!)!.lastSeq);
    }
    const nextFirst = new Array<number>(numbers.length);
    let next = Number.POSITIVE_INFINITY;
    for (let i = numbers.length - 1; i >= 0; i -= 1) {
      nextFirst[i] = next;
      next = Math.min(next, this.spans.get(numbers[i]!)!.firstSeq);
    }
    let runs = 0;
    let counted = 0;
    for (const baseline of this.baselines) {
      for (let i = 0; i < numbers.length; i += 1) {
        if (previousLast[i]! >= baseline.seq) continue;
        const span = this.spans.get(numbers[i]!)!;
        const first = nextFirst[i]!;
        if (first !== Number.POSITIVE_INFINITY) {
          if (baseline.seq < first) {
            runs += baseline.runs;
            counted += 1;
          }
        } else if (
          Number.isFinite(baseline.startedAt) &&
          baseline.startedAt <= span.lastAt
        ) {
          runs += baseline.runs;
          counted += 1;
        }
      }
    }
    return { runs, counted };
  }

  /** A non-agent record's compaction: usage and cost, never a turn. */
  private addCompactSpend(rec: StepRecord): void {
    const spend = compactSpend(
      rec,
      this.prices,
      this.priceIds,
      this.effortLevels,
    );
    if (!spend) return;
    const role =
      this.roleByStep[rec.step] ?? DEFAULT_ROLE_BY_STEP[rec.step] ?? rec.step;
    this.aggregates.usage = addUsage(this.aggregates.usage, spend.usage);
    recordCompactSpend(
      rec,
      role,
      spend.usage,
      this.aggregates.roles,
      this.aggregates.aliases,
      this.aggregates.models,
    );
  }

  private addTurn(rec: StepRecord): void {
    const priced = pricedRecord(
      rec,
      this.prices,
      this.priceIds,
      this.effortLevels,
    );
    const part = priced.usage;
    const unpriced = priced.costKnown ? 0 : 1;
    const promptBytes = rec.promptBytes ?? 0;
    const work = {
      edits: rec.edits?.files ?? 0,
      added: rec.edits?.added ?? 0,
      removed: rec.edits?.removed ?? 0,
    };
    this.aggregates.usage = addUsage(this.aggregates.usage, part);
    this.aggregates.unpricedTurns += unpriced;
    this.aggregates.turns += 1;
    this.aggregates.edits += work.edits;
    this.aggregates.addedLines += work.added;
    this.aggregates.removedLines += work.removed;
    const role =
      this.roleByStep[rec.step] ?? DEFAULT_ROLE_BY_STEP[rec.step] ?? rec.step;
    const launch = deriveLaunchKind(rec);
    recordGroups(
      rec,
      role,
      part,
      unpriced,
      promptBytes,
      work,
      launch,
      this.aggregates.roles,
      this.aggregates.aliases,
    );
    recordModels(
      rec,
      priced,
      part,
      unpriced,
      promptBytes,
      work,
      launch,
      this.aggregates.models,
    );
  }
}

/** One fresh account over `records`; writes reuse a cached one to stay incremental. */
export function statusAccounting(
  records: readonly StepRecord[],
  input: StatusAccountingInput = {},
): StatusAccounting {
  const accounting = new StatusAccounting(input);
  accounting.fold(records);
  return accounting;
}
