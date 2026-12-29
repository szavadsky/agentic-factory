import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { recordedConcernId } from "../../src/core/concerns.js";
import { fakeTurnResult } from "../../src/harness/fake/index.js";
import type { TurnRequest } from "../../src/harness/types.js";
import { funnelSections } from "../../src/kernel/context-pack/funnel.js";
import { derive } from "../../src/kernel/derive.js";
import { runStallPm, unmarkedConcerns } from "../../src/kernel/pm.js";
import { FOLD_VALIDITY_ASK } from "../../src/kernel/pm/concern-fold.js";
import { parseTaskFile, renderTaskFile } from "../../src/kernel/tasks.js";
import { task } from "./helpers.js";
import { whenTurn, writeTask, scriptStallJudgedNothing } from "./s2-helpers.js";
import { runDispatchScenario } from "./scenario-helpers.js";
import { outcome } from "./test-env.js";
import { promptWithFolder } from "./launch-folder-helpers.js";

const LIMIT_LINE = "keep old API — live callers depend on it";
const DEVIATION =
  "deviated from the milestone limit (keep old API): replaced it with the new API within the goal — callers migrated, gates green";

describe("task contract", () => {
  it("finishes a broad done-when QA reports as exhausted instead of parking it", async () => {
    await runDispatchScenario({
      tasks: [
        task("tune", {
          scope: ["tune.txt"],
          body: "Why: the suite is slow.\nDone when: reduce suite time in tune.txt as far as it goes; report what limits further gain.",
        }),
      ],
      script: (harness) => {
        scriptStallJudgedNothing(harness);
        harness.script((req: TurnRequest, ctx) => {
          fs.writeFileSync(path.join(req.cwd!, "tune.txt"), "tuned\n", "utf8");
          ctx.writeOutcome(
            outcome({
              ending: { ending: "integrate" },
              summary: "pursued the goal: tried batching and caching",
              changeSummary: "tune the slow path",
            }),
          );
          return fakeTurnResult(req);
        });
        harness.script(
          (req: TurnRequest, ctx) => {
            ctx.writeOutcome(
              outcome({
                ending: { ending: "integrate" },
                summary:
                  "exhausted: goal pursued (batching, caching tried); further gain limited by the serial gate",
                qa: { verdict: "accept" },
                concerns: [
                  {
                    kind: "risk",
                    text: "further gain limited by the serial gate",
                  },
                ],
              }),
            );
            return fakeTurnResult(req);
          },
          { when: whenTurn({ step: "qa" }) },
        );
        harness.script((req: TurnRequest, ctx) => {
          ctx.writeOutcome(
            outcome({
              ending: { ending: "integrate" },
              summary: "approved",
              verdict: "approve",
              changeSummary: "tune the slow path",
            }),
          );
          return fakeTurnResult(req);
        });
      },
      assert: async ({ dispatch, records, runtime, state }) => {
        expect(dispatch.reason).toBe("boundary");
        expect(state.tasks.tune!.status).toBe("merged");
        expect(
          records.filter((r) => r.slug === "tune" && r.step === "park"),
        ).toEqual([]);
        const queued = await unmarkedConcerns(runtime);
        expect(queued.map((concern) => concern.text)).toContain(
          "further gain limited by the serial gate",
        );
      },
    });
  });

  it("delivers a task reporting a limit deviation and routes its concern to the PM concerns turn, not the architect pack", async () => {
    const deviationId = recordedConcernId({
      kind: "choice",
      text: DEVIATION,
    });
    let pmPrompt = "";
    await runDispatchScenario({
      tasks: [task("deviate", { milestone: "m1", scope: ["deviate.txt"] })],
      prime: async (runtime) => {
        await runtime.store.plans.write(
          { kind: "goal" },
          [
            "# Plan",
            "",
            "## m1 — With limits",
            "- done: works",
            `- limits: ${LIMIT_LINE}`,
          ].join("\n"),
        );
      },
      script: (harness) => {
        scriptStallJudgedNothing(harness);
        harness.script(
          (req: TurnRequest, ctx) => {
            fs.writeFileSync(
              path.join(req.cwd!, "deviate.txt"),
              "new api\n",
              "utf8",
            );
            ctx.writeOutcome(
              outcome({
                ending: { ending: "integrate" },
                summary: "shipped the better solution within the goal",
                changeSummary: "replace the old API",
                concerns: [
                  {
                    kind: "choice",
                    text: DEVIATION,
                  },
                ],
              }),
            );
            return fakeTurnResult(req);
          },
          { when: whenTurn({ slug: "deviate", step: "implement" }) },
        );
        harness.script(
          (req: TurnRequest, ctx) => {
            ctx.writeOutcome(
              outcome({
                ending: { ending: "integrate" },
                summary: "accepted",
                qa: { verdict: "accept" },
              }),
            );
            return fakeTurnResult(req);
          },
          { when: whenTurn({ slug: "deviate", step: "qa" }) },
        );
        harness.script(
          (req: TurnRequest, ctx) => {
            ctx.writeOutcome(
              outcome({
                ending: { ending: "integrate" },
                summary: "approved",
                verdict: "approve",
                changeSummary: "replace the old API",
              }),
            );
            return fakeTurnResult(req);
          },
          { when: whenTurn({ slug: "deviate", step: "review" }) },
        );
      },
      assert: async ({ dispatch, harness, records, runtime, state }) => {
        expect(dispatch.reason).toBe("boundary");
        expect(state.tasks.deviate!.status).toBe("merged");
        expect(
          records.filter((r) => r.slug === "deviate" && r.step === "park"),
        ).toEqual([]);

        const queued = await unmarkedConcerns(runtime);
        expect(queued.map((concern) => concern.id)).toContain(deviationId);

        await writeTask(runtime, task("follower", { scope: ["f.txt"] }));
        harness.script(
          (req: TurnRequest, ctx) => {
            pmPrompt = promptWithFolder(req);
            const file = path.join(runtime.store.tasksDir, "follower.md");
            const current = parseTaskFile(
              fs.readFileSync(file, "utf8"),
              "follower",
            );
            fs.writeFileSync(
              file,
              renderTaskFile({
                ...current,
                concerns: [deviationId],
                body: `${current.body}\n\n${DEVIATION}\n${FOLD_VALIDITY_ASK}`,
              }),
              "utf8",
            );
            ctx.writeOutcome(
              outcome({ summary: `folded ${deviationId} into follower` }),
            );
            return fakeTurnResult(req);
          },
          { when: whenTurn({ step: "pm" }) },
        );
        await runStallPm(runtime, {
          iteration: 1,
          state: derive(
            await runtime.store.listTasks(),
            await runtime.store.listRecords(),
            runtime.configs.process.flows,
          ),
          slugs: [],
          cwd: runtime.paths.goalCheckout,
        });
        expect(pmPrompt).toContain(DEVIATION);

        const sections = funnelSections({
          concernRecords: await runtime.store.listRecords(),
          debtRecords: await runtime.store.listRecords(),
          tasks: await runtime.store.listTasks(),
          scope: {},
          planText: "",
        });
        expect(sections.forwarded.map((concern) => concern.id)).not.toContain(
          deviationId,
        );
      },
    });
  });
});
