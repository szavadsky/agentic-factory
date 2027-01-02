import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { fakeTurnResult } from "../../src/harness/fake/index.js";
import { causeText, task } from "./helpers.js";
import { scriptSettler, scriptStallLeave } from "./s2-helpers.js";
import { runDispatchScenario } from "./scenario-helpers.js";

describe("KERNEL0 scenario 9 — no progress over the item history", () => {
  it("routes an A, B, A sequence that only a history comparison catches to the settler", async () => {
    await runDispatchScenario({
      repo: {
        process: {
          flows: {
            "implement-review": {
              steps: [
                { id: "qa", enabled: false },
                {
                  id: "implement",
                  prompt: "implementer",
                  schema: "implement",
                  alias: "implementer",
                },
                {
                  id: "review",
                  prompt: "reviewer",
                  alias: "reviewer",
                  review: true,
                  changeRequests: 3,
                },
              ],
            },
          },
        },
      },
      tasks: [task("task", { scope: ["task.txt"] })],
      script: (harness) => {
        const implement =
          (content: string, label: string) => (req: any, ctx: any) => {
            fs.writeFileSync(
              path.join(req.cwd!, "task.txt"),
              `${content}\n`,
              "utf8",
            );
            ctx.writeOutcome({
              ending: { ending: "integrate" },
              summary: label,
              changeSummary: label,
              concerns: [],
              forward: [],
            });
            return fakeTurnResult(req);
          };
        const changes = (label: string) => (req: any, ctx: any) => {
          ctx.writeOutcome({
            ending: { ending: "integrate" },
            summary: label,
            verdict: "changes",
            changeSummary: label,
            concerns: [],
            forward: [],
          });
          return fakeTurnResult(req);
        };
        harness.script(implement("A", "attempt A"));
        harness.script(changes("round 1 needs work"));
        harness.script(implement("B", "attempt B"));
        harness.script(changes("round 2 needs work"));
        harness.script(implement("A", "attempt A again"));
        scriptSettler(harness, { summary: "park it", verdict: "reject" });
        scriptStallLeave(harness, ["task"]);
      },
      assert: ({ dispatch, records, state, harness, repo }) => {
        expect(dispatch.reason).toBe("boundary");
        expect(state.tasks.task!.status).toBe("parked");
        expect(state.tasks.task!.cause?.kind).toBe("no-progress");
        expect(causeText(state.tasks.task!.cause)).toContain(
          "implement r3 repeats r1",
        );
        expect(state.tasks.task!.turns).toBe(6);
        expect(harness.calls.length).toBe(7);

        const incidents = records.filter(
          (r) =>
            r.slug === "task" &&
            r.step === "park" &&
            r.cause?.kind === "no-progress",
        );
        expect(incidents.length).toBe(1);
        expect(
          repo.git(["show", "factory/demo:task.txt"], { allowFail: true }).code,
        ).not.toBe(0);
      },
    });
  });
});
