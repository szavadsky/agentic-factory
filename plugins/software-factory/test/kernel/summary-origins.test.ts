import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { removeTreeSync } from "../../src/core/fs-retry.js";
import { derive } from "../../src/kernel/derive.js";
import { createFolderStore } from "../../src/kernel/store.js";
import { writeIterationSummary } from "../../src/kernel/summary.js";
import { makeTmp } from "../helpers/tmp.js";
import { rec, task } from "./helpers.js";

describe("iteration summary origins and summons", () => {
  it("renders tasks by origin and consults by trigger", async () => {
    const root = makeTmp("factory-summary-origins-");
    const store = createFolderStore(path.join(root, "goal"), undefined, {});
    try {
      await store.ensureLayout();
      const tasks = [
        task("alpha", { source: "plan" }),
        task("beta", { source: "concern: 1", milestone: "m1-shape" }),
        task("gamma", { source: "plan-check: 1", milestone: "m1-shape" }),
        task("delta", { source: "plan", milestone: "m1-shape" }),
      ];
      const records = [
        rec(1, {
          slug: undefined,
          step: "architect",
          launchReason: "initial",
          outcome: {
            status: "done",
            summary: "planned",
            concerns: [],
            forward: [],
            decision: "continue",
          },
        }),
        rec(2, {
          slug: undefined,
          step: "architect",
          iteration: 2,
          launchReason: "steer",
          outcome: {
            status: "done",
            summary: "replanned",
            concerns: [],
            forward: [],
            decision: "continue",
          },
        }),
        rec(3, {
          slug: undefined,
          step: "architect",
          iteration: 2,
          outcome: {
            status: "done",
            summary: "replanned again",
            concerns: [],
            forward: [],
            decision: "continue",
          },
        }),
      ];
      const state = derive(tasks, records);
      await writeIterationSummary(store, {
        iteration: 2,
        state,
        records,
        tasks,
        plans: [
          {
            rel: "plan.md",
            text: [
              "# Plan",
              "",
              "## m1-shape — Plan shape",
              "",
              "- alpha — Alpha task.",
              "",
            ].join("\n"),
          },
        ],
        status: "in-progress",
      });
      const text = fs.readFileSync(
        path.join(store.goalDir, "iterations/2/summary.md"),
        "utf8",
      );
      expect(text).toContain(
        "## Origins\n- architect-bullet: 1\n- pm-follow-up: 1\n- plan-check-new: 1\n- pm-derive: 1",
      );
      expect(text).toContain(
        "## Summons\n- initial: 1\n- steer: 1\n- unknown: 1",
      );
    } finally {
      removeTreeSync(root);
    }
  });

  it("renders empty origins and summons as none", async () => {
    const root = makeTmp("factory-summary-origins-empty-");
    const store = createFolderStore(path.join(root, "goal"), undefined, {});
    try {
      await store.ensureLayout();
      const tasks = [task("open1")];
      const records = [
        rec(1, {
          slug: "open1",
          step: "implement",
          outcome: {
            ending: { ending: "integrate" },
            summary: "implemented",
            concerns: [],
            forward: [],
          },
        }),
      ];
      const state = derive(tasks, records);
      await writeIterationSummary(store, {
        iteration: 1,
        state,
        records,
        status: "in-progress",
      });
      const text = fs.readFileSync(
        path.join(store.goalDir, "iterations/1/summary.md"),
        "utf8",
      );
      expect(text).toContain("## Origins\n- none");
      expect(text).toContain("## Summons\n- none");
    } finally {
      removeTreeSync(root);
    }
  });
});
