import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { fakeTurnResult } from "../../src/harness/fake/index.js";
import { writeIterationSummary } from "../../src/kernel/summary.js";
import { causeText, task } from "./helpers.js";
import { whenTurn } from "./s2-helpers.js";
import { runDispatchScenario } from "./scenario-helpers.js";

describe("KERNEL0 scenario 8 — drain", () => {
  it("stops dispatching at the iteration turn limit, lets in-flight work finish and writes the summary", async () => {
    await runDispatchScenario({
      repo: {
        semaphores: [{ name: "overall", max: 2 }],
        limits: { overallSemaphore: "overall", turns: 1 },
      },
      tasks: [
        task("a", { scope: ["a.txt"] }),
        task("b", { scope: ["b.txt"] }),
        task("c", { scope: ["c.txt"] }),
      ],
      script: (harness) => {
        harness.script(
          (req, ctx) => {
            fs.writeFileSync(path.join(req.cwd!, "a.txt"), "a\n", "utf8");
            ctx.writeOutcome({
              ending: { ending: "integrate" },
              summary: "a implemented",
              changeSummary: "a implemented",
              concerns: [],
              forward: [],
            });
            return fakeTurnResult(req);
          },
          { when: whenTurn({ slug: "a", step: "implement" }) },
        );
        harness.script(
          (req, ctx) => {
            ctx.writeOutcome({
              ending: { ending: "integrate" },
              summary: "a approved",
              verdict: "approve",
              changeSummary: "a approved",
              concerns: [],
              forward: [],
            });
            return fakeTurnResult(req);
          },
          { when: whenTurn({ slug: "a", step: "review" }) },
        );
      },
      assert: async ({ dispatch, records, state, harness, runtime }) => {
        expect(dispatch.reason).toBe("drained");
        expect(causeText(dispatch.cause)).toContain("turn limit 1");
        expect(harness.calls.length).toBe(3);

        expect(state.tasks.a!.status).toBe("merged");
        expect(state.tasks.a!.turns).toBe(3);
        expect(state.tasks.b!.turns).toBe(0);
        expect(state.tasks.c!.turns).toBe(0);
        expect(
          records.filter((r) => r.slug === "b" && r.actor === "agent").length,
        ).toBe(0);
        expect(
          records.filter((r) => r.slug === "c" && r.actor === "agent").length,
        ).toBe(0);

        await writeIterationSummary(runtime.store, {
          iteration: 1,
          state,
          records,
          status: "in-progress",
        });
        expect(
          fs.existsSync(
            path.join(runtime.store.goalDir, "iterations/1/summary.md"),
          ),
        ).toBe(true);
      },
    });
  });

  it("drains on the iteration wall limit before dispatching anything", async () => {
    await runDispatchScenario({
      tasks: [task("task", { scope: ["task.txt"] })],
      script: () => {},
      prime: (runtime) => {
        runtime.limits.iterationWallMs = 0;
      },
      assert: ({ dispatch, records, harness }) => {
        expect(dispatch.reason).toBe("drained");
        expect(causeText(dispatch.cause)).toContain("wall limit");
        expect(harness.calls.length).toBe(0);
        expect(records.filter((r) => r.actor === "agent").length).toBe(0);
      },
    });
  });
});
