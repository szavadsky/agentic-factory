/**
 * Dispatch-level reviewer-first ordering: PM concern polling waits for a
 * raising task's reviewer to answer at the current revision, and a concern the
 * reviewer dismisses never starts a PM turn.
 */

import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { fakeTurnResult } from "../../src/harness/fake/index.js";
import { derive } from "../../src/kernel/derive.js";
import { runDispatch } from "../../src/kernel/dispatch.js";
import { pollConcernTurn } from "../../src/kernel/dispatch-concerns.js";
import {
  CONCERN_ID,
  CONCERN_TEXT,
  recordConcern,
  recordReviewAnswer,
} from "./concern-fixtures.js";
import { withFlow } from "./flow-harness.js";
import { task, waveDispatchState } from "./helpers.js";
import { promptWithFolder } from "./launch-folder-helpers.js";
import { whenTurn, writeTask } from "./s2-helpers.js";
import { writeHold, writePlan } from "./steer-holds-helpers.js";
import { outcome } from "./test-env.js";

describe("dispatch reviewer-first ordering", () => {
  it("does not trigger a PM concern turn before a poc task's reviewer answers", async () => {
    await withFlow({}, async ({ harness, runtime }) => {
      writePlan(runtime);
      await writeTask(
        runtime,
        task("dashboard-stack-poc", {
          kind: "spike",
          flow: "poc",
          nogit: true,
        }),
      );
      await recordConcern(runtime, "dashboard-stack-poc");
      let pmCalls = 0;
      harness.script(
        (req, ctx) => {
          pmCalls += 1;
          writeHold(runtime, CONCERN_ID, []);
          ctx.writeOutcome(outcome({ summary: "judged after review" }));
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "pm" }) },
      );

      const tasks = await runtime.store.listTasks();
      const beforeReview = await runtime.store.listRecords();
      const state = waveDispatchState(runtime);
      // Even with no eligible work left to fill capacity, PM waits for review.
      state.running.set("dashboard-stack-poc", {
        promise: Promise.resolve(),
        agent: true,
      });
      const snapBefore = derive(
        tasks,
        beforeReview,
        runtime.configs.process.flows,
      );
      expect(
        await pollConcernTurn(state, snapBefore, tasks, beforeReview),
      ).toMatchObject({ ran: false });
      expect(pmCalls).toBe(0);

      await recordReviewAnswer(runtime, "dashboard-stack-poc");
      const afterReview = await runtime.store.listRecords();
      const snapAfter = derive(
        tasks,
        afterReview,
        runtime.configs.process.flows,
      );
      expect(
        await pollConcernTurn(state, snapAfter, tasks, afterReview),
      ).toMatchObject({ ran: true });
      expect(pmCalls).toBe(1);
    });
  });

  it("never starts a PM turn when the reviewer dismisses the implementer's concern", async () => {
    await withFlow({}, async ({ harness, runtime }) => {
      writePlan(runtime);
      await writeTask(runtime, task("alpha", { scope: ["alpha.txt"] }));
      let pmCalls = 0;
      harness.script(
        (req, ctx) => {
          fs.writeFileSync(path.join(req.cwd!, "alpha.txt"), "alpha\n", "utf8");
          ctx.writeOutcome(
            outcome({
              ending: { ending: "integrate" },
              summary: "alpha implemented",
              changeSummary: "add alpha.txt",
              concerns: [{ kind: "risk", text: CONCERN_TEXT }],
            }),
          );
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "implement" }) },
      );
      harness.script(
        (req, ctx) => {
          ctx.writeOutcome(
            outcome({
              ending: { ending: "integrate" },
              summary: "dismissed",
              verdict: "approve",
              changeSummary: "dismissed",
              concerns: [
                {
                  kind: "risk",
                  text: CONCERN_TEXT,
                  dismiss: "immaterial",
                },
              ],
            }),
          );
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "review" }) },
      );
      harness.script(
        (req, ctx) => {
          pmCalls += 1;
          promptWithFolder(req);
          ctx.writeOutcome(outcome({ summary: "unexpected pm" }));
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "pm" }) },
      );

      const result = await runDispatch(runtime, {
        iteration: 1,
        seenSteers: [],
        steerWatchTickMs: 20,
      });
      expect(result.reason).toBe("boundary");
      expect(pmCalls).toBe(0);
    });
  });
});
