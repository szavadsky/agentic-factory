/** Live dispatch records the task engine consumes. */
import { describe, expect, it } from "bun:test";
import { derive } from "../../src/kernel/derive.js";
import { ENDING_CONCERN_STEP } from "../../src/kernel/record.js";
import { task } from "./helpers.js";
import { runDispatchScenario, scriptPmNote } from "./scenario-helpers.js";
import { scriptStallLeave } from "./s2-helpers.js";
import { integrate, scriptStep, taskOutcome } from "./task-endings-helpers.js";

describe("task engine live records and reviewer confirmation", () => {
  it("stamps output kind and flow revision on task records", async () => {
    await runDispatchScenario({
      tasks: [task("target", { scope: ["target.txt"] })],
      script: (harness) => {
        scriptStep(
          harness,
          "target",
          "implement",
          integrate("delivered", { changeSummary: "add target.txt" }),
          { name: "target.txt", content: "done\n" },
        );
        scriptStep(
          harness,
          "target",
          "review",
          integrate("approved", { verdict: "approve", changeSummary: "ok" }),
        );
        scriptPmNote(harness);
      },
      assert: ({ state, records }) => {
        expect(state.tasks.target?.status).toBe("merged");
        const own = records.filter((record) => record.slug === "target");
        const implement = own.find((record) => record.step === "implement");
        const review = own.find((record) => record.step === "review");
        expect(implement?.outputKind).toBe("implement");
        expect(review?.outputKind).toBe("review");
        const revisions = new Set(own.map((record) => record.flowRevision));
        expect(revisions.size).toBe(1);
        expect([...revisions][0]).toMatch(/^[0-9a-f]{16}$/);
      },
    });
  });

  it("writes a blocked proposal's concern once and parks only after the reviewer agrees", async () => {
    await runDispatchScenario({
      tasks: [task("target")],
      script: (harness, ctx) => {
        scriptStep(
          harness,
          "target",
          "implement",
          taskOutcome({
            ending: "no-commit",
            why: "blocked",
            note: "needs credentials",
          }),
        );
        scriptStep(
          harness,
          "target",
          "review",
          integrate("confirmed", { verdict: "approve" }),
        );
        scriptStallLeave(
          harness,
          ["target"],
          "left for the architect",
          () => ctx.runtime,
        );
      },
      assert: ({ runtime, records, state }) => {
        expect(state.tasks.target?.status).toBe("parked");
        expect(state.tasks.target?.cause?.kind).toBe("blocked");
        expect(records.filter((record) => record.step === "qa")).toEqual([]);
        const concerns = records.filter(
          (record) => record.step === ENDING_CONCERN_STEP,
        );
        expect(concerns).toHaveLength(1);
        // A restart re-derives the same parked task; no second concern record.
        const restarted = derive(
          [task("target")],
          records,
          runtime.configs.process.flows,
        );
        expect(restarted.tasks.target?.status).toBe("parked");
        expect(restarted.tasks.target?.cause?.kind).toBe("blocked");
        expect(
          records.filter((record) => record.step === ENDING_CONCERN_STEP),
        ).toHaveLength(1);
      },
    });
  });
});
