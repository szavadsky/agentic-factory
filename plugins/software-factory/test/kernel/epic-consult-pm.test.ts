/**
 * A parallel epic consult is followed by its epic's scoped PM derive: the PM
 * runs with the single epic scope, writes only that epic's task files and no
 * goal task or goal-plan, and a PM stop keeps the epic drained.
 */
import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { fakeTurnResult } from "../../src/harness/fake/index.js";
import { spawnEpicConsults } from "../../src/kernel/dispatch-epic-consult.js";
import { renderTaskFile } from "../../src/kernel/tasks.js";
import {
  decided,
  drainedState,
  goal,
  isPm,
  isSubarchitect,
  settle,
} from "./epic-consult-helpers.js";
import { task } from "./helpers.js";
import { cleanupFlowRepo, outcome } from "./s2-helpers.js";
import { epicTask, GOAL_PLAN } from "./saga-helpers.js";

describe("parallel epic consult PM derive", () => {
  it("runs only the epic's PM after the consult and leaves goal work untouched", async () => {
    const ctx = await goal();
    try {
      ctx.harness.script(
        (req, turned) => {
          fs.appendFileSync(
            path.join(ctx.goalDir, "epics/alpha.md"),
            "\n- `alpha.next` — create next.txt.\n  - done: next.txt exists.\n",
            "utf8",
          );
          turned.writeOutcome(
            outcome({ summary: "alpha re-planned", decision: "done" }),
          );
          return fakeTurnResult(req);
        },
        { when: isSubarchitect },
      );
      let pmCalls = 0;
      ctx.harness.script(
        (req, turned) => {
          pmCalls += 1;
          expect(req.prompt).toContain("- epic: `alpha`");
          expect(req.prompt).toContain(
            `- epic \`alpha\`: ${path.join(ctx.goalDir, "epics/alpha.md")}`,
          );
          expect(req.prompt).not.toContain("- goal:");
          const tasksDir = ctx.runtime.store.tasks.dir;
          fs.writeFileSync(
            path.join(tasksDir, "alpha.next.md"),
            epicTask("alpha.next", "alpha", "next.txt"),
            "utf8",
          );
          if (pmCalls === 1) {
            fs.writeFileSync(
              path.join(tasksDir, "stray.md"),
              renderTaskFile(task("stray", { source: "plan" })),
              "utf8",
            );
            fs.appendFileSync(
              path.join(ctx.goalDir, "plan.md"),
              "\n- stray.\n",
              "utf8",
            );
          }
          turned.writeOutcome(outcome({ summary: "filed alpha.next" }));
          return fakeTurnResult(req);
        },
        { when: isPm, fallback: true },
      );

      const state = drainedState(ctx.runtime, ["alpha"]);
      spawnEpicConsults(state);
      await settle(state);

      expect(pmCalls).toBe(2);
      const calls = ctx.harness.calls;
      const consultAt = calls.findIndex(isSubarchitect);
      const firstPmAt = calls.findIndex(isPm);
      expect(consultAt).toBeGreaterThanOrEqual(0);
      expect(firstPmAt).toBeGreaterThan(consultAt);

      const tasks = await ctx.runtime.store.listTasks();
      expect(tasks.find((file) => file.slug === "alpha.next")?.epic).toBe(
        "alpha",
      );
      expect(tasks.map((file) => file.slug)).not.toContain("stray");
      expect(fs.readFileSync(path.join(ctx.goalDir, "plan.md"), "utf8")).toBe(
        GOAL_PLAN,
      );

      const records = await ctx.runtime.store.listRecords();
      const rejected = records.filter(
        (record) =>
          record.step === "pm-validate" && record.architect === "alpha",
      );
      expect(rejected).toHaveLength(1);
      expect(JSON.stringify(rejected[0])).toContain("goal-level work");
      expect(JSON.stringify(rejected[0])).toContain("plan.md");
      expect(
        records.some(
          (record) =>
            record.step === "pm" &&
            record.architect === "alpha" &&
            record.outcome?.status === "done",
        ),
      ).toBe(true);
    } finally {
      cleanupFlowRepo(ctx.repo);
    }
  }, 60_000);

  it("records a failed consult, keeps the epic drained and drops a second trigger", async () => {
    const ctx = await goal();
    try {
      ctx.harness.script(
        (req) =>
          fakeTurnResult(req, { stop: { kind: "infra", cause: "quota" } }),
        { when: isSubarchitect },
      );
      const state = drainedState(ctx.runtime, ["alpha"]);
      expect(spawnEpicConsults(state)).toBe(true);
      // Same epic again while live: dropped.
      expect(spawnEpicConsults(state)).toBe(false);
      await settle(state);
      // And again after it failed: still dropped, no retry this iteration.
      expect(spawnEpicConsults(state)).toBe(false);

      expect(state.epicDrains.has("alpha")).toBe(true);
      expect(state.drain).toBeUndefined();
      expect(ctx.harness.calls.filter(isPm)).toHaveLength(0);
      expect(ctx.harness.calls.filter((c) => isSubarchitect(c))).toHaveLength(
        1,
      );
      const failed = (await ctx.runtime.store.listRecords()).filter(
        (r) => r.step === "subarchitect-parallel",
      );
      expect(failed).toHaveLength(1);
      expect(failed[0]?.architect).toBe("alpha");
      expect(JSON.stringify(failed[0])).toContain("quota");
    } finally {
      cleanupFlowRepo(ctx.repo);
    }
  }, 60_000);

  it("keeps the epic drained when its scoped PM stops on infrastructure", async () => {
    const ctx = await goal();
    try {
      ctx.harness.script(decided(), { when: isSubarchitect, fallback: true });
      ctx.harness.script(
        (req) =>
          fakeTurnResult(req, { stop: { kind: "infra", cause: "quota" } }),
        { when: isPm },
      );
      const state = drainedState(ctx.runtime, ["alpha"]);
      spawnEpicConsults(state);
      await settle(state);

      expect(state.epicDrains.has("alpha")).toBe(true);
      expect(ctx.harness.calls.filter(isPm)).toHaveLength(1);
      const failed = (await ctx.runtime.store.listRecords()).filter(
        (record) => record.step === "subarchitect-parallel",
      );
      expect(failed).toHaveLength(1);
      expect(JSON.stringify(failed[0])).toContain(
        "PM stopped on infrastructure",
      );
      expect(JSON.stringify(failed[0])).toContain("quota");
    } finally {
      cleanupFlowRepo(ctx.repo);
    }
  }, 60_000);
});
