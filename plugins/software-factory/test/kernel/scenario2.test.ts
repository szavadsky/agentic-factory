import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { fakeTurnResult } from "../../src/harness/fake/index.js";
import { formatCause } from "../../src/kernel/cause.js";
import { derive } from "../../src/kernel/derive.js";
import { next } from "../../src/kernel/next.js";
import { writeIterationSummary } from "../../src/kernel/summary.js";
import { causeText, task } from "./helpers.js";
import { scriptStallLeave } from "./s2-helpers.js";
import { runDispatchScenario } from "./scenario-helpers.js";
import { outcome } from "./test-env.js";

describe("KERNEL0 scenario 2 — last-call review decisions", () => {
  it("parks a last-call reject, leaves its dependent pending and merges an independent task", async () => {
    await runDispatchScenario({
      repo: {
        process: {
          flows: {
            "implement-review": {
              steps: [
                {
                  id: "implement",
                  prompt: "implementer",
                  alias: "implementer",
                },
                {
                  id: "review",
                  prompt: "reviewer",
                  alias: "reviewer",
                  review: true,
                  changeRequests: 1,
                },
              ],
            },
          },
        },
      },
      tasks: [
        task("alpha", { scope: ["alpha.txt"] }),
        task("beta", { scope: ["beta.txt"] }),
        task("gamma", { deps: ["alpha"], scope: ["gamma.txt"] }),
      ],
      script: (harness) => {
        // alpha parks on its last-call rejection while beta merges: the
        // wave-end stall gets the park.
        scriptStallLeave(harness, ["alpha"]);
        harness.script((req, ctx) => {
          fs.writeFileSync(path.join(req.cwd!, "alpha.txt"), "v1\n", "utf8");
          ctx.writeOutcome(
            outcome({ summary: "alpha v1", changeSummary: "add alpha.txt v1" }),
          );
          return fakeTurnResult(req);
        });
        harness.script((req, ctx) => {
          ctx.writeOutcome(
            outcome({
              summary: "alpha needs work",
              verdict: "changes",
              changeSummary: "request alpha v2",
              concerns: [
                {
                  kind: "risk",
                  calibration: "architect",
                  text: "alpha is shaky",
                },
              ],
            }),
          );
          return fakeTurnResult(req);
        });
        harness.script((req, ctx) => {
          fs.writeFileSync(path.join(req.cwd!, "alpha.txt"), "v2\n", "utf8");
          ctx.writeOutcome(
            outcome({
              summary: "alpha v2",
              changeSummary: "update alpha.txt v2",
            }),
          );
          return fakeTurnResult(req);
        });
        harness.script((req, ctx) => {
          ctx.writeOutcome(
            outcome({
              summary: "not salvageable",
              verdict: "reject",
              changeSummary: "reject alpha",
            }),
          );
          return fakeTurnResult(req);
        });
        harness.script((req, ctx) => {
          fs.writeFileSync(path.join(req.cwd!, "beta.txt"), "beta\n", "utf8");
          ctx.writeOutcome(
            outcome({
              summary: "beta implemented",
              changeSummary: "add beta.txt",
            }),
          );
          return fakeTurnResult(req);
        });
        harness.script((req, ctx) => {
          ctx.writeOutcome(
            outcome({
              summary: "beta approved",
              verdict: "approve",
              changeSummary: "add beta.txt",
            }),
          );
          return fakeTurnResult(req);
        });
      },
      assert: async ({ dispatch: result, records, runtime, repo }) => {
        expect(result.reason).toBe("boundary");
        const state = derive(
          await runtime.store.listTasks(),
          records,
          runtime.configs.process.flows,
        );
        expect(state.tasks.alpha!.status).toBe("parked");
        expect(causeText(state.tasks.alpha!.cause)).toContain(
          "review-rejected",
        );
        expect(state.tasks.beta!.status).toBe("merged");
        expect(state.tasks.gamma!.status).toBe("pending");
        expect(state.tasks.gamma!.phase).toBe("implement");
        expect(next(state, runtime.limits, new Set())).toEqual([
          { kind: "boundary" },
        ]);

        const park = records.find(
          (r) => r.slug === "alpha" && r.step === "park",
        );
        expect(causeText(park?.cause)).toContain("review-rejected");
        const commits = records.filter(
          (r) => r.slug === "alpha" && r.step === "commit",
        );
        expect(commits.length).toBe(4);
        expect(commits.every((r) => r.commit && r.tree)).toBe(true);
        expect(repo.git(["show", "factory/demo:beta.txt"]).stdout.trim()).toBe(
          "beta",
        );
        expect(
          repo.git(["show", "factory/demo:alpha.txt"], { allowFail: true })
            .code,
        ).not.toBe(0);

        await writeIterationSummary(runtime.store, {
          iteration: 1,
          state,
          records,
          status: "in-progress",
        });
        const summary = fs.readFileSync(
          path.join(runtime.store.goalDir, "iterations/1/summary.md"),
          "utf8",
        );
        expect(summary).toContain("## Parked by root cause");
        expect(summary).toMatch(
          /review-rejected\n {2}- alpha: not salvageable/,
        );
      },
    });
  }, 60_000);

  it("merges a last-call approve with concerns and records them as debt", async () => {
    await runDispatchScenario({
      repo: {
        process: {
          flows: {
            "implement-review": {
              steps: [
                {
                  id: "implement",
                  prompt: "implementer",
                  alias: "implementer",
                },
                {
                  id: "review",
                  prompt: "reviewer",
                  alias: "reviewer",
                  review: true,
                  changeRequests: 1,
                },
              ],
            },
          },
        },
      },
      tasks: [task("task", { scope: ["task.txt"] })],
      script: (harness) => {
        harness.script((req, ctx) => {
          fs.writeFileSync(path.join(req.cwd!, "task.txt"), "v1\n", "utf8");
          ctx.writeOutcome(
            outcome({ summary: "v1", changeSummary: "add task.txt v1" }),
          );
          return fakeTurnResult(req);
        });
        harness.script((req, ctx) => {
          ctx.writeOutcome(
            outcome({
              summary: "first pass needs work",
              verdict: "changes",
              changeSummary: "request v2 changes",
              concerns: [
                {
                  kind: "risk",
                  calibration: "architect",
                  text: "first concern",
                },
              ],
            }),
          );
          return fakeTurnResult(req);
        });
        harness.script((req, ctx) => {
          fs.writeFileSync(path.join(req.cwd!, "task.txt"), "v2\n", "utf8");
          ctx.writeOutcome(
            outcome({ summary: "v2", changeSummary: "update task.txt v2" }),
          );
          return fakeTurnResult(req);
        });
        harness.script((req, ctx) => {
          ctx.writeOutcome(
            outcome({
              summary: "ships with its remaining risk recorded",
              verdict: "approve",
              changeSummary: "approve task.txt v2",
              concerns: [
                {
                  kind: "uncertainty",
                  calibration: "architect",
                  text: "last concern",
                },
              ],
            }),
          );
          return fakeTurnResult(req);
        });
      },
      assert: async ({ dispatch: result, records, runtime }) => {
        expect(result.reason).toBe("boundary");
        const state = derive(
          await runtime.store.listTasks(),
          records,
          runtime.configs.process.flows,
        );
        expect(state.tasks.task!.status).toBe("merged");
        const debt = records.find(
          (r) => r.slug === "task" && r.step === "debt",
        );
        expect(debt?.outcome?.concerns[0]?.kind).toBe("debt");
        expect(debt?.outcome?.concerns[0]?.text).toBe("last concern");

        await writeIterationSummary(runtime.store, {
          iteration: 1,
          state,
          records,
          status: "in-progress",
        });
        const summary = fs.readFileSync(
          path.join(runtime.store.goalDir, "iterations/1/summary.md"),
          "utf8",
        );
        expect(summary).toContain("last concern");
      },
    });
  }, 60_000);
});
