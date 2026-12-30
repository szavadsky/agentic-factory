import { describe, expect, it, spyOn } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { statusGoal } from "../../src/cli/commands.js";
import type { CheckResult } from "../../src/core/checks/types.js";
import { removeTreeSync } from "../../src/core/fs-retry.js";
import { logger } from "../../src/core/logger.js";
import {
  loadConfigs,
  resolveGoalPaths,
  resolveLaunchTarget,
} from "../../src/kernel/config.js";
import {
  deliveredConcerns,
  windowRecords,
} from "../../src/kernel/record-window.js";
import { statusAccounting } from "../../src/kernel/status-accounting.js";
import { latestPmSummary } from "../../src/kernel/status-summary.js";
import {
  openConcernEntries,
  statusSteers,
} from "../../src/kernel/status-triage.js";
import {
  createFolderStore,
  duplicateSeqs,
  foldFirstBySeq,
  recordPath,
} from "../../src/kernel/store.js";
import {
  suiteWalls,
  testRuntimeComparison,
} from "../../src/kernel/test-runtimes.js";
import type { StepRecord } from "../../src/kernel/types.js";
import { wasteAccounting } from "../../src/kernel/waste.js";
import { testPriceSource } from "../helpers/price-source.js";
import { makeTmp } from "../helpers/tmp.js";
import { createTmpRepo } from "../helpers/tmp-repo.js";
import { usageCosting } from "../helpers/usage.js";
import { rec, script, task } from "./helpers.js";
import { outcome } from "./test-env.js";

/**
 * A sealed record on disk under an explicit directory name, bypassing the
 * append-only seq allocator so two records can share one seq. JSON parses as
 * YAML, so the store reads these files as it reads its own writes.
 */
function plantRecord(
  recordsDir: string,
  name: string,
  started: Record<string, unknown>,
  end: Record<string, unknown>,
): string {
  const dir = path.join(recordsDir, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "started.yaml"), JSON.stringify(started));
  fs.writeFileSync(path.join(dir, "end.yaml"), JSON.stringify(end));
  return dir;
}

function sealedTwin(
  recordsDir: string,
  name: string,
  record: StepRecord,
  endPatch: Record<string, unknown> = {},
): string {
  const { endedAt, ...started } = record as unknown as Record<string, unknown>;
  return plantRecord(recordsDir, name, started, { endedAt, ...endPatch });
}

describe("duplicateSeqs", () => {
  it("groups records sharing a seq in first-seen order", () => {
    const first = rec(2, { step: "implement" });
    const other = rec(1, { step: "pm" });
    const twin = rec(2, { step: "review" });
    expect(duplicateSeqs([first, other, twin])).toEqual([
      { seq: 2, records: [first, twin] },
    ]);
  });

  it("returns nothing when every seq is unique", () => {
    expect(duplicateSeqs([])).toEqual([]);
    expect(duplicateSeqs([rec(1), rec(2)])).toEqual([]);
  });
});

describe("record index under a duplicate seq", () => {
  it("reports planted twins once, naming both dirs, and keeps each twin's own end", async () => {
    const root = makeTmp("factory-duplicate-index-");
    const store = createFolderStore(path.join(root, "goal"), undefined, {});
    try {
      await store.ensureLayout();
      await store.writeTask(task("a"));
      sealedTwin(store.recordsDir, "00007-i1-a-implement-r1", rec(7), {
        outcome: outcome({ summary: "twin one" }),
      });
      sealedTwin(
        store.recordsDir,
        "00007-i1-b-review-r1",
        rec(7, { slug: "b", step: "review" }),
        { outcome: outcome({ summary: "twin two" }) },
      );

      const warnSpy = spyOn(logger, "warn").mockImplementation(() => {});
      try {
        const records = await store.listRecords();
        expect(records.map((r) => r.seq)).toEqual([7, 7]);
        expect(warnSpy).toHaveBeenCalledTimes(1);
        const line = String(warnSpy.mock.calls[0]?.[0] ?? "");
        expect(line).toContain("duplicate seq 7");
        expect(line).toContain("00007-i1-a-implement-r1");
        expect(line).toContain("00007-i1-b-review-r1");
        // No cross-pair: each twin reads the end its own directory holds.
        const bySlug = new Map(records.map((r) => [r.slug, r]));
        expect(bySlug.get("a")?.outcome?.summary).toBe("twin one");
        expect(bySlug.get("b")?.outcome?.summary).toBe("twin two");
      } finally {
        warnSpy.mockRestore();
      }
    } finally {
      removeTreeSync(root);
    }
  });

  it("reads a grafted end seq as its own seq and yields no duplicate", async () => {
    const root = makeTmp("factory-duplicate-graft-");
    const store = createFolderStore(path.join(root, "goal"), undefined, {});
    try {
      await store.ensureLayout();
      // The FI-110 shape: an end.yaml carrying another record's seq.
      sealedTwin(store.recordsDir, "00008-i1-a-implement-r1", rec(8), {
        seq: 9,
      });

      const warnSpy = spyOn(logger, "warn").mockImplementation(() => {});
      try {
        const records = await store.listRecords();
        expect(records).toHaveLength(1);
        expect(records[0]?.seq).toBe(8);
        expect(duplicateSeqs(records)).toEqual([]);
        expect(warnSpy).toHaveBeenCalledTimes(1);
        expect(String(warnSpy.mock.calls[0]?.[0] ?? "")).toContain(
          "identity key(s)",
        );
      } finally {
        warnSpy.mockRestore();
      }
    } finally {
      removeTreeSync(root);
    }
  });
});

describe("status readers under a duplicate seq", () => {
  const twins: [StepRecord, StepRecord] = [
    rec(1, { usage: usageCosting(0.5, 0, 0) }),
    rec(1, {
      step: "review",
      startedAt: new Date(500).toISOString(),
      usage: usageCosting(0.25, 0, 0),
    }),
  ];

  it("folds the first twin and reports the duplicate", () => {
    const warnSpy = spyOn(logger, "warn").mockImplementation(() => {});
    try {
      const account = statusAccounting(twins);
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(String(warnSpy.mock.calls[0]?.[0] ?? "")).toContain(
        "duplicate seq 1",
      );
      expect(account.view().work.turns).toBe(1);
      expect(account.view().cost.harnessCostUsd).toBeCloseTo(0.5, 10);
      expect(account.fold(twins)).toBe(0);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("picks the later twin summary deterministically", () => {
    const first = rec(5, {
      step: "pm",
      outcome: outcome({ summary: "first twin" }),
    });
    const second = rec(5, {
      step: "pm",
      startedAt: new Date(500).toISOString(),
      outcome: outcome({ summary: "second twin" }),
    });
    expect(latestPmSummary([first, second])?.text).toBe("second twin");
    expect(latestPmSummary([first, second])?.record).toBe(recordPath(second));
  });

  it("attributes each twin's concerns to its own record", () => {
    const concernTwin = (step: string, text: string): StepRecord =>
      rec(3, {
        step,
        outcome: outcome({
          concerns: [{ kind: "risk", text, evidence: step }],
        }),
      });
    const a = concernTwin("implement", "twin-a debt");
    const b = concernTwin("review", "twin-b debt");
    const entries = deliveredConcerns([a, b]).map(({ record, concern }) => ({
      step: record.step,
      record: recordPath(record),
      evidence: concern.evidence,
      text: concern.text,
    }));
    expect(entries).toHaveLength(2);
    for (const entry of entries) {
      const twin = entry.text === "twin-a debt" ? a : b;
      expect(entry.step).toBe(twin.step);
      expect(entry.record).toBe(recordPath(twin));
      expect(entry.evidence).toBe(twin.step);
    }
    // The open view links a twice-raised fingerprint to one record only.
    const open = openConcernEntries([a, b]);
    const twinOpen = open.filter((entry) => entry.text.endsWith("debt"));
    expect(twinOpen.map((entry) => entry.record).sort()).toEqual(
      [recordPath(a), recordPath(b)].sort(),
    );
  });

  it("folds twin steer routes to one deterministic entry", () => {
    const routeTwin = (startedAt: string): StepRecord =>
      rec(4, {
        step: "steer-routes",
        actor: "script",
        alias: undefined,
        model: undefined,
        startedAt,
        outcome: outcome({
          steerRoutes: [{ steer: "s1", route: "task" as const }],
        }),
      });
    const first = routeTwin(new Date(0).toISOString());
    const second = routeTwin(new Date(500).toISOString());
    const steers = statusSteers([first, second], undefined);
    expect(steers).toHaveLength(1);
    expect(steers[0]?.state).toBe("routed");
    expect(steers[0]?.record).toBe(recordPath(second));
  });

  it("keeps both twins in the window with own-record attribution", () => {
    const a = rec(3, {
      step: "implement",
      outcome: outcome({
        ending: { ending: "integrate" },
        concerns: [{ kind: "risk", text: "twin-a" }],
      }),
    });
    const b = rec(3, {
      step: "review",
      startedAt: new Date(500).toISOString(),
      outcome: outcome({
        ending: { ending: "integrate" },
        concerns: [{ kind: "risk", text: "twin-b" }],
      }),
    });
    const windowed = windowRecords([rec(1), a, b], { kind: "seq", seq: 3 });
    expect(windowed).toEqual([a, b]);
    const delivered = deliveredConcerns([a, b]);
    expect(delivered).toHaveLength(2);
    for (const { record, concern } of delivered) {
      expect(concern.text).toBe(
        record.step === "implement" ? "twin-a" : "twin-b",
      );
    }
  });
});

describe("factory status under a duplicate seq", () => {
  it("reports a planted duplicate in plain and json status, and stays silent when clean", async () => {
    const repo = createTmpRepo();
    try {
      repo.writeFile(
        ".factory/repo.yaml",
        "baseBranch: main\nartifactRoot: .factory/artifacts\n",
      );
      const target = resolveLaunchTarget(repo.dir);
      const configs = loadConfigs(target, {});
      const paths = resolveGoalPaths(configs, target, "demo");
      fs.mkdirSync(paths.goalDir, { recursive: true });

      const clean = await statusGoal(repo.dir, "demo");
      expect(clean.recordWarnings).toEqual([]);
      const cleanJson = await statusGoal(repo.dir, "demo", {
        json: true,
        priceSource: testPriceSource(repo.dir),
      });
      expect(
        (JSON.parse(cleanJson.statusJson!) as { duplicateSeqs?: unknown })
          .duplicateSeqs,
      ).toBeUndefined();

      fs.mkdirSync(paths.recordsDir, { recursive: true });
      const first = rec(7);
      const second = rec(7, { slug: "b", step: "review" });
      sealedTwin(paths.recordsDir, "00007-i1-a-implement-r1", first);
      sealedTwin(paths.recordsDir, "00007-i1-b-review-r1", second);

      const plain = await statusGoal(repo.dir, "demo");
      expect(plain.recordWarnings).toHaveLength(1);
      expect(plain.recordWarnings[0]).toContain("duplicate record seq 7");
      expect(plain.recordWarnings[0]).toContain(recordPath(first));
      expect(plain.recordWarnings[0]).toContain(recordPath(second));

      const json = await statusGoal(repo.dir, "demo", {
        json: true,
        priceSource: testPriceSource(repo.dir),
      });
      const parsed = JSON.parse(json.statusJson!) as {
        duplicateSeqs: { seq: number; records: string[] }[];
        work: { turns: number };
      };
      expect(parsed.duplicateSeqs).toEqual([
        {
          seq: 7,
          records: [recordPath(first), recordPath(second)].sort(),
        },
      ]);
      // The snapshot still folds one contribution per seq.
      expect(parsed.work.turns).toBe(1);
    } finally {
      repo.cleanup();
    }
  });
});

describe("foldFirstBySeq", () => {
  it("keeps the first record per seq in first-seen order", () => {
    const first = rec(2, { step: "implement" });
    const other = rec(1, { step: "pm" });
    const twin = rec(2, { step: "review" });
    expect(foldFirstBySeq([first, other, twin])).toEqual([first, other]);
  });

  it("upgrades an unsealed first-seen to its sealed twin", () => {
    const open = rec(2, { endedAt: undefined });
    const sealed = rec(2, { step: "review" });
    expect(foldFirstBySeq([open, sealed])).toEqual([sealed]);
    expect(foldFirstBySeq([sealed, open])).toEqual([sealed]);
    expect(foldFirstBySeq([open])).toEqual([open]);
  });

  it("returns every record when each seq is unique", () => {
    const records = [rec(1), rec(2)];
    expect(foldFirstBySeq(records)).toEqual(records);
    expect(foldFirstBySeq([])).toEqual([]);
  });
});

describe("test runtimes under a duplicate seq", () => {
  const runtimeChecks = (
    tests: Record<string, number>,
  ): StepRecord["checks"] => [
    {
      name: "tests",
      ok: true,
      summary: "pass",
      output: "",
      fingerprint: "fp",
      details: { testRuntimes: tests },
    } satisfies CheckResult,
  ];

  it("resolves a testRuntimesFrom reference to the first twin and reports the seq", () => {
    const first = script(7, {
      step: "baseline",
      checks: runtimeChecks({ "a.test > fast": 10 }),
    });
    const second = script(7, {
      slug: "b",
      step: "baseline",
      startedAt: new Date(500).toISOString(),
      checks: runtimeChecks({ "b.test > slow": 20 }),
    });
    const merge = script(8, { slug: "b", step: "merge", testRuntimesFrom: 7 });
    const records = [first, second, merge];
    expect(duplicateSeqs(records)).toEqual([
      { seq: 7, records: [first, second] },
    ]);
    const comparison = testRuntimeComparison(records);
    expect(comparison?.goalStart.tests).toEqual({ "a.test > fast": 10 });
    expect(comparison?.current?.tests).toEqual({ "a.test > fast": 10 });
  });

  it("resolves the suite wall to the first twin", () => {
    const wallChecks = (): StepRecord["checks"] => [
      {
        name: "tests",
        ok: true,
        summary: "pass",
        output: "",
        fingerprint: "fp",
        details: {
          testRunConditions: {
            cache: "miss",
            workers: 4,
            fileCount: 2,
            suite: "fast",
          },
        },
      } satisfies CheckResult,
    ];
    const first = script(7, {
      step: "checks",
      wallMs: 1000,
      checks: wallChecks(),
    });
    const second = script(7, {
      slug: "b",
      step: "checks",
      wallMs: 2000,
      startedAt: new Date(500).toISOString(),
      checks: wallChecks(),
    });
    const walls = suiteWalls([first, second]);
    expect(walls).toHaveLength(1);
    expect(walls[0]).toMatchObject({ suite: "fast", wallMs: 1000, seq: 7 });
  });
});

describe("waste under a duplicate seq", () => {
  const roleOf = (step: string): string => step;

  it("attributes the failure to the first twin's own record and reports the seq", () => {
    const first = rec(5, {
      slug: "a",
      outcome: outcome({ status: "failed", summary: "twin-a failed" }),
    });
    const second = rec(5, {
      slug: "b",
      startedAt: new Date(500).toISOString(),
      outcome: outcome({
        ending: { ending: "integrate" },
        summary: "twin-b clean",
      }),
    });
    const records = [first, second];
    expect(duplicateSeqs(records)).toEqual([
      { seq: 5, records: [first, second] },
    ]);
    const accounting = wasteAccounting({ records, roleOf });
    expect(accounting.turns).toBe(1);
    expect(accounting.counts.implementerFailure).toBe(1);
    expect(accounting.entries[0]?.record).toBe(recordPath(first));
    expect(accounting.entries[0]?.evidence).toBe(recordPath(first));
  });

  it("skips the second twin instead of pairing its failure with the first twin's turn", () => {
    const first = rec(5, {
      slug: "a",
      outcome: outcome({
        ending: { ending: "integrate" },
        summary: "twin-a clean",
      }),
    });
    const second = rec(5, {
      slug: "b",
      startedAt: new Date(500).toISOString(),
      outcome: outcome({ status: "failed", summary: "twin-b failed" }),
    });
    const accounting = wasteAccounting({ records: [first, second], roleOf });
    expect(accounting.turns).toBe(0);
    expect(accounting.entries).toEqual([]);
  });

  it("keeps the first twin's reason when the second twin fails differently", () => {
    const first = rec(5, {
      slug: "a",
      outcome: outcome({ status: "failed", summary: "twin-a failed" }),
    });
    const second = rec(5, {
      slug: "b",
      startedAt: new Date(500).toISOString(),
      stop: { kind: "infra", cause: "network", details: "ECONNRESET" },
    });
    const accounting = wasteAccounting({ records: [first, second], roleOf });
    expect(accounting.turns).toBe(1);
    expect(accounting.entries[0]).toMatchObject({
      reason: "implementerFailure",
      record: recordPath(first),
      evidence: recordPath(first),
    });
  });
});
