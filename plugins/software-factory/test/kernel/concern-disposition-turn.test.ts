/**
 * The PM concern route's in-flight rules: a fold into a running task is
 * rejected while the fold is pending, an explicit disposition refuses a
 * ghost-task hold, concern turns are batched and single-flight, and a
 * design-carrying task keeps a fold appended after its design block.
 * Capacity scheduling of concern turns lives in
 * concern-disposition-turn-capacity.test.ts; mid-iteration and background
 * triggers live in concern-disposition-turn-mid-iteration.test.ts.
 */

import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { recordedConcernId } from "../../src/core/concerns.js";
import { fakeTurnResult } from "../../src/harness/fake/index.js";
import { derive } from "../../src/kernel/derive.js";
import { pollConcernTurn } from "../../src/kernel/dispatch-concerns.js";
import { holdsDir } from "../../src/kernel/mailbox.js";
import { FOLD_VALIDITY_ASK } from "../../src/kernel/pm/concern-fold.js";
import {
  CONCERN_TURN_BATCH,
  runStallPm,
  unmarkedConcerns,
} from "../../src/kernel/pm.js";
import { parseTaskFile, renderTaskFile } from "../../src/kernel/tasks.js";
import {
  CONCERN_ID,
  CONCERN_TEXT,
  pmRefusal,
  recordConcern,
  recordReviewAnswer,
  recordRisk,
  runConcernLadder,
  stallWithConcern,
} from "./concern-fixtures.js";
import { withFlow } from "./flow-harness.js";
import { task, waveDispatchState } from "./helpers.js";
import { promptWithFolder } from "./launch-folder-helpers.js";
import { cleanupFlowRepo, whenTurn, writeTask } from "./s2-helpers.js";
import { writeHold, writePlan } from "./steer-holds-helpers.js";
import { outcome } from "./test-env.js";

describe("fold into an in-flight task", () => {
  it("rejects the fold with the fold-pending rule named and rolls it back", async () => {
    const { repo, runtime, harness, state } = await stallWithConcern();
    try {
      let pmCalls = 0;
      let secondPrompt = "";
      harness.script(
        (req, ctx) => {
          pmCalls += 1;
          if (pmCalls === 1) {
            const file = path.join(runtime.store.tasksDir, "gamma.md");
            const current = parseTaskFile(
              fs.readFileSync(file, "utf8"),
              "gamma",
            );
            fs.writeFileSync(
              file,
              renderTaskFile({
                ...current,
                concerns: [CONCERN_ID],
                body: `${current.body}\n\nFolded ${CONCERN_ID}: ${CONCERN_TEXT}. ${FOLD_VALIDITY_ASK}.`,
              }),
              "utf8",
            );
          } else {
            secondPrompt = promptWithFolder(req);
            writeHold(runtime, CONCERN_ID, []);
          }
          ctx.writeOutcome(outcome({ summary: `pm rung ${pmCalls}` }));
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "pm" }), fallback: true },
      );
      await runStallPm(runtime, {
        iteration: 1,
        state,
        slugs: [],
        cwd: runtime.paths.goalCheckout,
        running: new Set(["gamma"]),
      });
      expect(pmCalls).toBe(2);
      expect(secondPrompt).toContain("[pm/fold-pending]");
      const records = await runtime.store.listRecords();
      const rejection = records.find(
        (record) =>
          record.step === "pm-validate" &&
          record.cause?.detail.includes("fold-pending"),
      );
      expect(rejection?.cause?.detail).toContain("[pm/fold-pending]");
      const gamma = parseTaskFile(
        fs.readFileSync(path.join(runtime.store.tasksDir, "gamma.md"), "utf8"),
        "gamma",
      );
      expect(gamma.concerns ?? []).toEqual([]);
      // The accepted second rung forwarded the concern: its hold stands.
      expect(await unmarkedConcerns(runtime)).toEqual([]);
      expect(
        fs.existsSync(path.join(holdsDir(runtime.store), `${CONCERN_ID}.yaml`)),
      ).toBe(true);
    } finally {
      cleanupFlowRepo(repo);
    }
  });
});

describe("explicit concern disposition", () => {
  it("refuses a concern hold naming a ghost task, drops the mark, then accepts the forward hold", async () => {
    const fixture = await stallWithConcern();
    const { repo, runtime } = fixture;
    try {
      const run = await runConcernLadder(fixture, (rt, rung) =>
        writeHold(rt, CONCERN_ID, rung === 1 ? ["ghost"] : []),
      );
      expect(run.calls).toBe(2);
      expect(run.markSurvived).toBe(false);
      expect(run.retryPrompt).toContain("unknown task(s): ghost");
      expect(await pmRefusal(runtime, "unknown task(s): ghost")).toContain(
        `concern ${CONCERN_ID} hold names unknown task(s): ghost`,
      );
      expect(run.result.left).toEqual(["alpha"]);
      expect(
        fs.existsSync(path.join(holdsDir(runtime.store), `${CONCERN_ID}.yaml`)),
      ).toBe(true);
      expect(await unmarkedConcerns(runtime)).toEqual([]);
    } finally {
      cleanupFlowRepo(repo);
    }
  });
});

describe("concern turn batch", () => {
  it("lists one batch with a remainder count and later turns reach the rest", async () => {
    const { repo, runtime, harness, state } = await stallWithConcern();
    try {
      const riskIds: string[] = [];
      for (let i = 0; i < 27; i++) {
        const text = `batch risk ${i}`;
        await recordRisk(runtime, "gamma", text);
        riskIds.push(recordedConcernId({ kind: "risk", text }));
      }
      await recordReviewAnswer(runtime, "gamma");
      const allIds = [CONCERN_ID, ...riskIds];
      const listedIn = (prompt: string) =>
        allIds.filter((id) => prompt.includes(`- ${id} [`));
      let pmCalls = 0;
      const prompts: string[] = [];
      harness.script(
        (req, ctx) => {
          pmCalls += 1;
          const effective = promptWithFolder(req);
          prompts.push(effective);
          for (const id of allIds) {
            if (effective.includes(`- ${id} [`)) writeHold(runtime, id, []);
          }
          if (pmCalls === 1) {
            ctx.writeOutcome(
              outcome({
                summary: "pm rung 1",
                stallRoutes: [
                  { slug: "alpha", action: "leave", reason: "needs a ruling" },
                ],
              }),
            );
          } else {
            ctx.writeOutcome(outcome({ summary: `pm rung ${pmCalls}` }));
          }
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "pm" }), fallback: true },
      );
      const first = await runStallPm(runtime, {
        iteration: 1,
        state,
        slugs: ["alpha"],
        cwd: runtime.paths.goalCheckout,
      });
      expect(first.left).toEqual(["alpha"]);
      expect(listedIn(prompts[0]!)).toHaveLength(CONCERN_TURN_BATCH);
      expect(prompts[0]).toContain("3 more item(s)");
      const firstPrompt = prompts[0]!;
      expect(firstPrompt.indexOf(`- ${CONCERN_ID} [`)).toBeLessThan(
        firstPrompt.indexOf(`- ${riskIds[0]} [`),
      );
      expect(firstPrompt.indexOf(`- ${riskIds[0]} [`)).toBeLessThan(
        firstPrompt.indexOf(`- ${riskIds[1]} [`),
      );
      expect(
        (await unmarkedConcerns(runtime)).map((entry) => entry.id),
      ).toEqual(riskIds.slice(-3));
      await runStallPm(runtime, {
        iteration: 1,
        state,
        slugs: [],
        cwd: runtime.paths.goalCheckout,
      });
      expect(listedIn(prompts[1]!)).toHaveLength(3);
      expect(prompts[1]).not.toContain("more item(s)");
      expect(await unmarkedConcerns(runtime)).toEqual([]);
    } finally {
      cleanupFlowRepo(repo);
    }
  });
});

describe("single flight", () => {
  it("never runs a second concern turn while one is in flight", async () => {
    await withFlow({}, async ({ harness, runtime }) => {
      writePlan(runtime);
      await writeTask(runtime, task("alpha", { scope: ["alpha.txt"] }));
      await writeTask(runtime, task("beta", { scope: ["beta.txt"] }));
      await recordConcern(runtime, "beta");
      await recordReviewAnswer(runtime, "beta");
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let pmCalls = 0;
      harness.script(
        async (req, ctx) => {
          pmCalls += 1;
          await gate;
          writeHold(runtime, CONCERN_ID, []);
          ctx.writeOutcome(outcome({ summary: "forwarded" }));
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "pm" }) },
      );
      const tasks = await runtime.store.listTasks();
      const records = await runtime.store.listRecords();
      const state = waveDispatchState(runtime);
      // Both tasks in flight, so no eligible work can fill capacity and the
      // debounced turn is due.
      state.running.set("alpha", { promise: Promise.resolve(), agent: true });
      state.running.set("beta", { promise: Promise.resolve(), agent: true });
      const snapshot = derive(tasks, records, runtime.configs.process.flows);
      // Default test debounce rounds to 0 ms, so the turn is due at once.
      const first = pollConcernTurn(state, snapshot, tasks, records);
      const second = await Promise.race([
        pollConcernTurn(state, snapshot, tasks, records),
        new Promise((resolve) => setTimeout(() => resolve("timeout"), 2_000)),
      ]);
      expect(second).toMatchObject({ ran: false });
      release();
      expect(await first).toMatchObject({ ran: true });
      expect(pmCalls).toBe(1);
    });
  });
});

describe("design-carrying task folds", () => {
  it("keeps a fold appended after the kernel design block and validates it", async () => {
    await withFlow({}, async ({ harness, runtime }) => {
      const DESIGN = "## Design\n\nThe chosen design is extraction.";
      const plan = `# Plan\n\n${DESIGN}\n\n## alpha\nAlpha work.\n`;
      fs.writeFileSync(
        path.join(runtime.store.goalDir, "plan.md"),
        plan,
        "utf8",
      );
      const note = "Why: alpha.\nDone when: alpha works.";
      await writeTask(
        runtime,
        task("alpha", {
          design: ["Design"],
          body: `${note}\n\n## Design (from the plan)\n\n${DESIGN}`,
        }),
      );
      await recordRisk(runtime, "beta", CONCERN_TEXT);
      let pmCalls = 0;
      harness.script(
        (req, ctx) => {
          pmCalls += 1;
          const file = path.join(runtime.store.tasksDir, "alpha.md");
          const current = parseTaskFile(fs.readFileSync(file, "utf8"), "alpha");
          const fold = `## Concern ${CONCERN_ID} (folded by the PM; risk, architect; raised by beta implement r1)\n\n${CONCERN_TEXT}.\n\n${FOLD_VALIDITY_ASK}.`;
          fs.writeFileSync(
            file,
            renderTaskFile({
              ...current,
              concerns: [...(current.concerns ?? []), CONCERN_ID],
              body: `${current.body}\n\n${fold}`,
            }),
            "utf8",
          );
          ctx.writeOutcome(outcome({ summary: "folded the concern" }));
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "pm" }), fallback: true },
      );
      const state = derive(
        await runtime.store.listTasks(),
        await runtime.store.listRecords(),
        runtime.configs.process.flows,
      );
      const result = await runStallPm(runtime, {
        iteration: 1,
        state,
        slugs: [],
        cwd: runtime.paths.goalCheckout,
      });
      expect(result).toEqual({ continued: [], left: [] });
      expect(pmCalls).toBe(1);
      const records = await runtime.store.listRecords();
      expect(
        records.some((record) => record.step === "pm-validate" && !record.ok),
      ).toBe(false);
      const after = parseTaskFile(
        fs.readFileSync(path.join(runtime.store.tasksDir, "alpha.md"), "utf8"),
        "alpha",
      );
      expect(after.concerns).toContain(CONCERN_ID);
      expect(after.body).toContain(`## Concern ${CONCERN_ID}`);
      expect(after.body).toContain(FOLD_VALIDITY_ASK);
      expect(after.body.indexOf("## Design (from the plan)")).toBeLessThan(
        after.body.indexOf(`## Concern ${CONCERN_ID}`),
      );
    });
  });
});
