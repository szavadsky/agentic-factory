import { describe, expect, it } from "bun:test";
import path from "node:path";
import { removeTreeSync } from "../../src/core/fs-retry.js";
import { derive } from "../../src/kernel/derive.js";
import {
  buildStatus,
  readStatus,
  writeStatus,
} from "../../src/kernel/status.js";
import { statusSchema } from "../../src/kernel/status-schema.js";
import { createFolderStore } from "../../src/kernel/store.js";
import type {
  ArchitectReason,
  RecordStart,
  StepRecord,
} from "../../src/kernel/types.js";
import { offlinePrices } from "../helpers/price-source.js";
import { makeTmp } from "../helpers/tmp.js";
import { rec, task } from "./helpers.js";

const PLAN = [
  "# Plan",
  "",
  "## m1-shape — Plan shape",
  "",
  "- done: alpha exists.",
  "",
  "- alpha — Alpha task.",
  "- alpha2 — Second bullet.",
  "",
].join("\n");

/** One task per origin, plus the first-match-wins edges. */
function originTasks() {
  return [
    task("alpha", { source: "plan" }),
    task("alpha2", { source: "concern: 2" }),
    task("beta", { source: "concern: 2", milestone: "m1-shape" }),
    task("gamma", { source: "plan-check: 2", milestone: "m1-shape" }),
    task("delta", { source: "plan-check: 2", base: "parked1" }),
    task("parked1", { source: "plan" }),
    task("epsilon", { source: "stall: 2" }),
    task("zeta", { source: "steer: s1" }),
    task("eta", { source: "plan", milestone: "m1-shape" }),
    task("theta", { source: "plan / m1-shape" }),
    task("kappa", { source: "test" }),
  ];
}

function architect(seq: number, patch: Partial<StepRecord> = {}): StepRecord {
  return rec(seq, {
    slug: undefined,
    step: "architect",
    alias: "architect",
    outcome: {
      status: "done",
      summary: "planned",
      concerns: [],
      forward: [],
      decision: "continue",
    },
    ...patch,
  });
}

describe("status origins and summons", () => {
  it("counts tasks by origin and consults by trigger under the published schema", () => {
    const tasks = originTasks();
    const records = [
      architect(1, { launchReason: "initial" }),
      architect(2, { launchReason: "initial", iteration: 2 }),
      architect(3, { launchReason: "concerns", iteration: 2 }),
      architect(4, { launchReason: "iteration-done", iteration: 3 }),
      architect(5, { launchReason: "steer", iteration: 3 }),
      architect(6, { launchReason: "relaunch", iteration: 4 }),
      architect(7, { iteration: 4 }),
      architect(8, {
        iteration: 4,
        launchReason: "bogus" as unknown as ArchitectReason,
      }),
      rec(9, {
        slug: undefined,
        step: "subarchitect",
        architect: "core",
        outcome: {
          status: "done",
          summary: "epic planned",
          concerns: [],
          forward: [],
          decision: "continue",
        },
      }),
      rec(10, { slug: undefined, step: "architect-compact" }),
    ];
    const status = buildStatus({
      goal: "demo",
      state: derive(tasks, records),
      tasks,
      records,
      plans: [{ rel: "plan.md", text: PLAN }],
      updatedAt: "2026-01-02T03:04:05.000Z",
    });
    // alpha2 is a bullet despite its concern source; gamma is plan-check-new
    // despite its milestone; theta names its milestone in the source; kappa
    // and parked1 match no rule and fall to the derive bucket.
    expect(status.origins).toEqual({
      "architect-bullet": 2,
      "pm-follow-up": 1,
      "plan-check-new": 1,
      "plan-check-rework": 1,
      stall: 1,
      steer: 1,
      "pm-derive": 4,
    });
    // The unstamped record and the foreign trigger both count as unknown;
    // subarchitect and compact records are epic work, not consults.
    expect(status.summons).toEqual({
      initial: 2,
      concerns: 1,
      "iteration-done": 1,
      steer: 1,
      relaunch: 1,
      consult: 0,
      unknown: 2,
    });
    const json = JSON.parse(JSON.stringify(status));
    expect(statusSchema.parse(json)).toEqual(json);
  });

  it("writes origins and summons from the plans on disk", async () => {
    const root = makeTmp("factory-status-origins-");
    const store = createFolderStore(path.join(root, "goal"), undefined, {});
    try {
      await store.ensureLayout();
      await store.writeTask(task("merged1", { title: "Merge one" }));
      await store.writeTask(task("open1"));
      await store.writeTask(
        task("followup1", { source: "concern: 1", milestone: "m1-shape" }),
      );
      const agent: RecordStart = {
        iteration: 1,
        step: "architect",
        round: 1,
        actor: "agent",
        alias: "architect",
        model: { id: "fake" },
      };
      await store.appendRecord(agent, {
        outcome: {
          status: "done",
          summary: "planned",
          concerns: [],
          forward: [],
        },
      });
      await store.writeFile(
        "plan.md",
        [
          "# Plan",
          "",
          "## m1-shape — Plan shape",
          "",
          "- merged1 — Merge one.",
          "- open1 — Open one.",
          "",
        ].join("\n"),
      );
      await writeStatus({
        store,
        flows: {},
        priceSource: offlinePrices(root),
      });
      const parsed = JSON.parse((await readStatus(store))!) as {
        origins: unknown;
        summons: unknown;
      };
      expect(parsed.origins).toEqual({
        "architect-bullet": 2,
        "pm-follow-up": 1,
        "plan-check-new": 0,
        "plan-check-rework": 0,
        stall: 0,
        steer: 0,
        "pm-derive": 0,
      });
      expect(parsed.summons).toEqual({
        initial: 0,
        concerns: 0,
        "iteration-done": 0,
        steer: 0,
        relaunch: 0,
        consult: 0,
        unknown: 1,
      });
    } finally {
      removeTreeSync(root);
    }
  });
});
