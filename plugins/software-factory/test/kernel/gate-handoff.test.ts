import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { fakeTurnResult } from "../../src/harness/fake/index.js";
import { task } from "./helpers.js";
import { whenTurn } from "./s2-helpers.js";
import { runDispatchScenario } from "./scenario-helpers.js";
import { outcome } from "./test-env.js";
import { promptWithFolder } from "./launch-folder-helpers.js";

describe("gate-handoff-log", () => {
  it("passes the checks result, tree and log to the reviewer", async () => {
    const prompts: string[] = [];
    await runDispatchScenario({
      repo: { gates: [{ id: "unit", command: "test -f fixed.txt" }] },
      tasks: [task("task", { scope: ["broken.txt"] })],
      script: (harness) => {
        // The initial turn leaves the gate red.
        harness.script((req, ctx) => {
          fs.writeFileSync(path.join(req.cwd!, "broken.txt"), "bad\n", "utf8");
          ctx.writeOutcome(
            outcome({
              summary: "wrote broken",
              changeSummary: "add broken.txt",
            }),
          );
          return fakeTurnResult(req);
        });
        // The first red gate goes to the decider before any fix round.
        harness.script(
          (req, ctx) => {
            ctx.writeOutcome(
              outcome({
                summary: "the unit gate is broken by the task",
                verdict: "changes",
              }),
            );
            return fakeTurnResult(req);
          },
          { when: whenTurn({ step: "decide" }) },
        );
        // The gate-fix turn makes the gate green and gives the branch a real diff.
        harness.script((req, ctx) => {
          fs.writeFileSync(path.join(req.cwd!, "fixed.txt"), "fixed\n", "utf8");
          ctx.writeOutcome(
            outcome({
              summary: "fixed the gate",
              changeSummary: "add fixed.txt",
            }),
          );
          return fakeTurnResult(req);
        });
        // Review turn.
        harness.script((req, ctx) => {
          prompts.push(promptWithFolder(req));
          ctx.writeOutcome(
            outcome({
              summary: "approved",
              verdict: "approve",
              changeSummary: "add fixed.txt",
            }),
          );
          return fakeTurnResult(req);
        });
      },
      assert: ({ records, runtime }) => {
        const checks = records
          .filter(
            (record) =>
              record.slug === "task" &&
              record.step === "checks" &&
              record.ok === true,
          )
          .at(-1);
        expect(checks?.tree).toBeTruthy();
        expect(prompts).toHaveLength(1);
        expect(prompts[0]).toContain(checks!.tree);
        const checksLog = runtime.store.records.checksLog(checks!);
        expect(prompts[0]).toContain(checksLog);
        expect(fs.existsSync(checksLog)).toBe(true);
        expect(fs.existsSync(path.join(checksLog, "started.yaml"))).toBe(true);
      },
    });
  }, 60_000);
});
