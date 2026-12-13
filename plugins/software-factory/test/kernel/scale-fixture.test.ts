import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
  buildScaleFixture,
  HISTORIC_CONCERN_LENGTHS,
  type ScaleFixture,
  type ScaleViewKey,
} from "../helpers/scale-fixture.js";
import type { StepRecord } from "../../src/kernel/types.js";

function quantile(lengths: readonly number[], p: number): number {
  const sorted = [...lengths].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1)]!;
}

const VIEW_KEYS: ScaleViewKey[] = [
  "architectPackPreparer",
  "architectPackFallback",
  "epicPack",
  "planCheckerPrompt",
  "pmPrompt",
  "status",
  "summary",
  "contextData",
  "planBullets",
];

/**
 * Concern composition derived from delivered records, not generator
 * counters: a re-raise is a recorded concern whose raising task differs
 * from the earliest-seq raiser of the same text (the consumer's view).
 */
function recordConcernStats(records: readonly StepRecord[]) {
  const byText = new Map<string, { seq: number; slug: string }[]>();
  let recorded = 0;
  let forwardLines = 0;
  let planCheckRecords = 0;
  for (const record of records) {
    if (record.step === "plancheck") planCheckRecords++;
    forwardLines += record.outcome?.forward?.length ?? 0;
    for (const concern of record.outcome?.concerns ?? []) {
      recorded++;
      const occs = byText.get(concern.text) ?? [];
      occs.push({ seq: record.seq, slug: record.slug ?? "" });
      byText.set(concern.text, occs);
    }
  }
  let reRaises = 0;
  for (const occs of byText.values()) {
    occs.sort((a, b) => a.seq - b.seq);
    const first = occs[0]!.slug;
    reRaises += occs.filter((o) => o.slug !== first).length;
  }
  return {
    recorded,
    distinctTexts: byText.size,
    reRaiseShare: recorded === 0 ? 0 : reRaises / recorded,
    forwardLines,
    planCheckRecords,
  };
}

describe("customer-scale no-model fixture", () => {
  let base: ScaleFixture;

  beforeAll(async () => {
    base = await buildScaleFixture();
  }, 60_000);

  afterAll(() => {
    base?.cleanup();
  }, 120_000);

  it("builds hundreds of mixed-state tasks and ~2700 concerns in seconds", () => {
    const { counts } = base;
    expect(counts.tasks).toBeGreaterThanOrEqual(300);
    for (const status of [
      "merged",
      "finished",
      "parked",
      "cancelled",
      "ready",
      "pending",
    ]) {
      expect(counts.byStatus[status] ?? 0).toBeGreaterThan(0);
    }
    expect(counts.parkedTasks).toBeGreaterThanOrEqual(40);
    expect(counts.iterations).toBe(10);
    expect(counts.epics.length).toBeGreaterThanOrEqual(3);
    expect(base.manifest.projects.length).toBeGreaterThanOrEqual(3);
  });

  it("keeps at least 100 undisposed distinct concerns and 40 open plan-bullet tasks after dispositions", () => {
    expect(base.counts.undisposedConcerns).toBeGreaterThanOrEqual(100);
    expect(base.counts.undisposedTexts).toBeGreaterThanOrEqual(100);
    expect(base.counts.openDebts).toBeGreaterThan(0);
    expect(base.counts.openWithPlanBullets).toBeGreaterThanOrEqual(40);
  });

  it("matches historic concern text and evidence length quantiles", () => {
    const textMedian = quantile(base.counts.concernTextLengths, 0.5);
    const textP95 = quantile(base.counts.concernTextLengths, 0.95);
    const {
      textMedian: wantTextMedian,
      textP95: wantTextP95,
      evidenceMedian,
      evidenceP95,
    } = HISTORIC_CONCERN_LENGTHS;
    expect(
      Math.abs(textMedian - wantTextMedian) / wantTextMedian,
    ).toBeLessThanOrEqual(0.15);
    expect(Math.abs(textP95 - wantTextP95) / wantTextP95).toBeLessThanOrEqual(
      0.2,
    );
    const evMedian = quantile(base.counts.evidenceLengths, 0.5);
    const evP95 = quantile(base.counts.evidenceLengths, 0.95);
    expect(
      Math.abs(evMedian - evidenceMedian) / evidenceMedian,
    ).toBeLessThanOrEqual(0.15);
    expect(Math.abs(evP95 - evidenceP95) / evidenceP95).toBeLessThanOrEqual(
      0.25,
    );
  });

  it("renders every history-sensitive view with a byte size", () => {
    for (const key of VIEW_KEYS) {
      expect(base.bytes[key]).toBeGreaterThan(0);
    }
    // Both boundary prompts render through loadPrompts: no x-<name> filler
    // for launch defaults and no unrendered placeholders.
    for (const key of ["pmPrompt", "planCheckerPrompt"] as const) {
      const view = base.texts[key];
      expect(view).not.toMatch(/\bx-[a-z][a-z0-9-]*/);
      expect(view).not.toContain("{{");
    }
    // History-heavy views stay within the byte budget.
    for (const key of [
      "architectPackPreparer",
      "architectPackFallback",
      "epicPack",
    ] as const) {
      expect(base.bytes[key]).toBeLessThanOrEqual(100_000);
    }
    // Full sections actually render (not vacuously collapsed-empty), and the
    // fixture's code map scope line shows up in the full pack.
    expect(base.bytes.architectPackPreparer).toBeGreaterThan(
      base.bytes.architectPackFallback,
    );
    expect(base.texts.architectPackPreparer).toContain("Scope:");
    expect(base.texts.architectPackPreparer).toContain("open plan tasks");
  });

  it("round-trips through the temp store's own readers", async () => {
    const records = await base.store.listRecords();
    expect(records.length).toBe(base.counts.records);
    const stats = recordConcernStats(records);
    expect(stats.recorded).toBe(base.counts.recordedConcerns);
    expect(stats.recorded).toBeGreaterThanOrEqual(2600);
    expect(stats.recorded).toBeLessThanOrEqual(2800);
    expect(stats.distinctTexts).toBeGreaterThanOrEqual(950);
    expect(stats.distinctTexts).toBeLessThanOrEqual(1050);
    expect(stats.reRaiseShare).toBeGreaterThanOrEqual(0.35);
    expect(stats.reRaiseShare).toBeLessThanOrEqual(0.45);
    expect(stats.forwardLines).toBe(base.counts.forwardLines);
    expect(stats.forwardLines).toBeGreaterThan(100);
    expect(stats.planCheckRecords).toBeGreaterThanOrEqual(10);
    const tasks = await base.store.listTasks();
    expect(tasks.length).toBe(base.counts.tasks);
  }, 60_000);

  it("doubling closed history leaves open work identical", async () => {
    const doubled = await buildScaleFixture({ doubleHistory: true });
    try {
      expect(doubled.counts.tasks).toBeGreaterThan(base.counts.tasks);
      expect(doubled.counts.records).toBeGreaterThan(base.counts.records);
      expect(doubled.counts.closedHistoryConcerns).toBeGreaterThan(0);
      // One-run render equality: packs re-rendered from doubled closed history
      // in this run equal this run's base packs (closed history is excluded,
      // not appended).
      expect(base.doubledPackTexts.architectPackPreparer).toBe(
        base.texts.architectPackPreparer,
      );
      expect(base.doubledPackTexts.epicPack).toBe(base.texts.epicPack);
      expect(base.bytes.architectPackPreparer).toBeLessThanOrEqual(100_000);
      expect(base.bytes.epicPack).toBeLessThanOrEqual(100_000);
      // Closed-history slugs never leak into the doubled fixture's packs.
      expect(doubled.texts.architectPackPreparer).not.toContain("scale-hist-");
      expect(doubled.texts.epicPack).not.toContain("scale-hist-");
      expect(doubled.bytes.planCheckerPrompt).toEqual(
        base.bytes.planCheckerPrompt,
      );
      expect(doubled.bytes.pmPrompt).toEqual(base.bytes.pmPrompt);
      expect(doubled.openWork).toEqual(base.openWork);
    } finally {
      doubled.cleanup();
    }
  }, 120_000);

  it("PM concern turn and plan-checker prompts stay bounded as open concerns double", async () => {
    const doubled = await buildScaleFixture({ distinctConcerns: 2000 });
    try {
      expect(doubled.counts.undisposedConcerns).toBeGreaterThan(
        base.counts.undisposedConcerns,
      );
      // Both prompts list one bounded batch; neither grows with the backlog.
      expect(doubled.bytes.planCheckerPrompt).toBeLessThanOrEqual(
        Math.ceil(base.bytes.planCheckerPrompt * 1.1),
      );
      // The concern turn lists one batch; measured base 47,859 bytes at 277
      // undisposed vs doubled 48,083 at 399.
      expect(doubled.bytes.pmPrompt).toBeLessThanOrEqual(
        Math.ceil(base.bytes.pmPrompt * 1.1),
      );
    } finally {
      doubled.cleanup();
    }
  }, 120_000);
});
