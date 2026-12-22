import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { recordedConcernId } from "../../src/core/concerns.js";
import fs from "node:fs";
import path from "node:path";
import { derive } from "../../src/kernel/derive.js";
import { storePlanBulletBaseline } from "../../src/kernel/pm/plan-bullets.js";
import type { OpenTask } from "../../src/kernel/pm/plan-bullets-types.js";
import { renderDashboard } from "../../src/kernel/dashboard.js";
import { buildStatus, type StatusDocument } from "../../src/kernel/status.js";
import { openConcernEntries } from "../../src/kernel/status-triage.js";
import {
  buildScaleFixture,
  type ScaleFixture,
} from "../helpers/scale-fixture.js";
import { rec, task } from "./helpers.js";
import { cleanupFlowRepo, makeRuntime, setupFlowRepo } from "./s2-helpers.js";

/** Replace a fixture's temp dir so two builds compare on content, not paths. */
function normalized(value: unknown, dir: string): unknown {
  if (typeof value === "string") return value.split(dir).join("<dir>");
  if (Array.isArray(value)) return value.map((item) => normalized(item, dir));
  if (value !== null && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, normalized(item, dir)]),
    );
  return value;
}

/** The summary's Distance block: from its heading to the next section. */
function distanceBlock(text: string): string {
  const start = text.indexOf("## Distance");
  const end = text.indexOf("\n## ", start + 1);
  return text.slice(start, end === -1 ? undefined : end);
}

describe("scale fixture: closed history does not grow the bounded artifacts", () => {
  let base: ScaleFixture;
  let doubled: ScaleFixture;

  beforeAll(async () => {
    base = await buildScaleFixture();
    doubled = await buildScaleFixture({ doubleHistory: true });
  }, 120_000);

  afterAll(() => {
    base?.cleanup();
    doubled?.cleanup();
  }, 120_000);

  it("keeps context-data.json identical under doubled closed history", () => {
    expect(
      normalized(JSON.parse(doubled.texts.contextData), doubled.dir),
    ).toEqual(normalized(JSON.parse(base.texts.contextData), base.dir));
  });

  it("keeps the summary distance and cancelled line identical", () => {
    expect(distanceBlock(doubled.texts.summary)).toBe(
      distanceBlock(base.texts.summary),
    );
    const cancelled = (text: string) =>
      text.split("\n").filter((line) => line.startsWith("- cancelled:"));
    expect(cancelled(doubled.texts.summary)).toEqual(
      cancelled(base.texts.summary),
    );
    // The distance carries the open-debt count, never the listing.
    const distance = distanceBlock(doubled.texts.summary);
    expect(distance).toMatch(/- open debt \(\d+\):/);
    for (const debtText of doubled.openWork.openDebtTexts)
      expect(distance).not.toContain(debtText);
  });

  it("keeps plan bullets and the status open panel identical", () => {
    expect(doubled.texts.planBullets).toBe(base.texts.planBullets);
    const baseStatus = JSON.parse(base.texts.status) as StatusDocument & {
      concerns?: unknown;
    };
    const doubledStatus = JSON.parse(doubled.texts.status) as StatusDocument & {
      concerns?: unknown;
    };
    expect(doubledStatus.openConcerns).toEqual(baseStatus.openConcerns);
    expect(baseStatus.concerns).toBeUndefined();
    expect(doubledStatus.concerns).toBeUndefined();
    expect(doubledStatus.recordedConcerns).toBeGreaterThan(
      baseStatus.recordedConcerns,
    );
    expect(doubledStatus.distance).toEqual(baseStatus.distance);
    expect(typeof baseStatus.distance.openDebt).toBe("number");
    expect(baseStatus.distance.openDebt).toBeGreaterThan(0);
    expect(doubledStatus.distance.openDebt).toBe(baseStatus.distance.openDebt);

    const occurrences = (text: string, fragment: string) =>
      text.split(fragment).length - 1;
    const debtTexts = [
      ...new Set(
        baseStatus.openConcerns
          .filter((entry) => entry.kind === "debt")
          .map((entry) => entry.text)
          // The raw text is the needle in both status.json and dashboard
          // html, so escaped HTML/JSON characters would never match.
          .filter((text) => !/[<>&"'\\]/.test(text)),
      ),
    ];
    expect(debtTexts.length).toBeGreaterThan(0);
    const dashboards = {
      base: renderDashboard(baseStatus),
      doubled: renderDashboard(doubledStatus),
    };
    for (const debtText of debtTexts) {
      expect(occurrences(base.texts.status, debtText)).toBe(1);
      expect(occurrences(doubled.texts.status, debtText)).toBe(1);
      expect(occurrences(dashboards.base, debtText)).toBe(1);
      expect(occurrences(dashboards.doubled, debtText)).toBe(1);
    }
  });
});

describe("status packBytes and the undisposed panel", () => {
  const panelRecords = [
    rec(1, {
      step: "architect",
      packBytes: 999,
      outcome: {
        status: "done",
        summary: "first pack",
        concerns: [
          { kind: "risk", calibration: "owner", text: "open risk note" },
          { kind: "debt", calibration: "architect", text: "open debt note" },
          { kind: "debt", calibration: "fyi", text: "fyi debt note" },
          { kind: "risk", calibration: "fyi", text: "fyi risk note" },
        ],
        forward: ["an architect remark"],
      },
    }),
    rec(2, {
      step: "architect",
      packBytes: 12345,
      shownConcerns: [
        recordedConcernId({ kind: "forward", text: "an architect remark" }),
      ],
      outcome: {
        status: "done",
        summary: "second pack",
        concerns: [],
        forward: [],
      },
    }),
  ];

  it("lists each undisposed concern once, debt included, no append", () => {
    const entries = openConcernEntries(panelRecords);
    expect(entries.map((entry) => entry.text).sort()).toEqual([
      "open debt note",
      "open risk note",
    ]);
    expect(entries.filter((entry) => entry.kind === "debt")).toHaveLength(1);
  });

  it("shows the last pack's measured bytes and the recorded count", () => {
    const tasks = [task("open1")];
    const status = buildStatus({
      goal: "demo",
      state: derive(tasks, panelRecords),
      tasks,
      records: panelRecords,
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    expect(status.packBytes).toBe(12345);
    expect(status.recordedConcerns).toBe(4);
    const noPack = buildStatus({
      goal: "demo",
      state: derive(tasks, []),
      tasks,
      records: [],
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    expect(noPack.packBytes).toBeUndefined();
    expect("packBytes" in noPack).toBe(false);
  });

  it("keeps legacy map bytes apart from the iteration pack measurement", () => {
    const records = [
      rec(1, {
        step: "architect",
        packBytes: 4321,
        iterationPackBytes: null,
      }),
      rec(2, {
        step: "implement",
        packBytes: 345,
        iterationPackBytes: null,
      }),
      rec(3, {
        step: "architect",
        packBytes: 234,
        iterationPackBytes: 6789,
      }),
    ];
    const tasks = [task("open1")];
    const status = buildStatus({
      goal: "demo",
      state: derive(tasks, records),
      tasks,
      records,
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    expect(status.packBytes).toBe(6789);
    const legacy = [rec(1, { step: "architect", packBytes: 4321 })];
    expect(
      buildStatus({
        goal: "demo",
        state: derive(tasks, legacy),
        tasks,
        records: legacy,
        updatedAt: "2026-01-01T00:00:00.000Z",
      }).packBytes,
    ).toBe(4321);
  });
});

describe("plan bullet baseline carries open bullets only", () => {
  const PLAN_1 = [
    "# Plan",
    "",
    "## m1 — First milestone",
    "",
    "- open1 — Open one.",
    "  scope: slice for m1",
    "- done1 — Done one.",
    "  scope: slice for m1",
    "",
  ].join("\n");
  const PLAN_2 = `${PLAN_1}- done2 — Done two.\n  scope: slice for m1\n- done3 — Done three.\n  scope: slice for m1\n`;
  const open = (slug: string): OpenTask => ({
    slug,
    status: "pending",
    revision: 1,
    milestone: "m1",
  });
  const closed = (slug: string, status: OpenTask["status"]): OpenTask => ({
    slug,
    status,
    revision: 1,
    milestone: "m1",
  });

  function readBaseline(dir: string, iteration: number) {
    return JSON.parse(
      fs.readFileSync(
        path.join(dir, `iterations/${iteration}/plan-bullets.json`),
        "utf8",
      ),
    ) as {
      plans: Record<string, Record<string, string>>;
      milestones?: Record<string, Record<string, string>>;
      revisions?: Record<string, number>;
      texts?: Record<string, string>;
    };
  }

  it("drops merged, finished and cancelled bullets and stays identical when closed bullets double", async () => {
    const { repo, goal } = setupFlowRepo();
    try {
      const runtime = await makeRuntime(repo, goal, {});
      await runtime.store.writeFile("plan.md", PLAN_2);
      const tasks1 = [open("open1"), closed("done1", "merged")];
      await storePlanBulletBaseline(
        runtime,
        1,
        [{ rel: "plan.md", text: PLAN_1 }],
        tasks1,
      );
      const first = readBaseline(runtime.store.goalDir, 1);
      expect(Object.keys(first.plans["plan.md"]!)).toEqual(["open1"]);
      expect(first.texts?.["plan.md"]).toContain("open1");
      expect(first.texts?.["plan.md"]).not.toContain("done1");
      expect(Object.keys(first.milestones?.["plan.md"] ?? {})).toEqual([
        "open1",
      ]);
      expect(first.revisions).toEqual({ open1: 1 });

      const tasks2 = [
        open("open1"),
        closed("done1", "merged"),
        closed("done2", "finished"),
        closed("done3", "cancelled"),
      ];
      await storePlanBulletBaseline(
        runtime,
        2,
        [{ rel: "plan.md", text: PLAN_2 }],
        tasks2,
      );
      const second = readBaseline(runtime.store.goalDir, 2);
      expect(second.plans).toEqual(first.plans);
      expect(second.milestones).toEqual(first.milestones);
      expect(second.revisions).toEqual(first.revisions);
      expect(second.texts).toEqual(first.texts);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);

  it("prunes a legacy baseline's closed entries on the next store", async () => {
    const { repo, goal } = setupFlowRepo();
    try {
      const runtime = await makeRuntime(repo, goal, {});
      await runtime.store.writeFile("plan.md", PLAN_1);
      await runtime.store.iterations.write(
        1,
        "plan-bullets.json",
        `${JSON.stringify({
          plans: {
            "plan.md": {
              done1: "- done1 — Done one.",
              open1: "- open1 — Open one.",
            },
          },
          milestones: { "plan.md": { done1: "section", open1: "section" } },
          revisions: { done1: 1, open1: 1 },
        })}\n`,
      );
      await storePlanBulletBaseline(
        runtime,
        2,
        [{ rel: "plan.md", text: PLAN_1 }],
        [open("open1"), closed("done1", "merged")],
      );
      const stored = readBaseline(runtime.store.goalDir, 2);
      expect(Object.keys(stored.plans["plan.md"]!)).toEqual(["open1"]);
      expect(Object.keys(stored.milestones?.["plan.md"] ?? {})).toEqual([
        "open1",
      ]);
      expect(stored.revisions).toEqual({ open1: 1 });
      expect(stored.texts?.["plan.md"]).not.toContain("done1");
      expect(stored.texts?.["plan.md"]).toContain("open1");
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);
});
