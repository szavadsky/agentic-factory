import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import yaml from "yaml";
import { fakeTurnResult } from "../../src/harness/fake/index.js";
import { type GoalMetrics, writeMetrics } from "../../src/kernel/metrics.js";
import { writeIterationSummary } from "../../src/kernel/summary.js";
import { causeText, task } from "./helpers.js";
import {
  cleanupProbe,
  flakyCommand,
  GateProbe,
  makeGateProbe,
  runs,
} from "./multirepo-landing-helpers.js";
import { scriptStallLeave } from "./s2-helpers.js";
import { runDispatchScenario } from "./scenario-helpers.js";
import { outcome } from "./test-env.js";

const quote = (value: string): string => `'${value}'`;

/** Always green; its count proves green gates never re-run. */
function greenCommand(probe: GateProbe): string {
  return `echo run >> ${quote(probe.count)}`;
}

describe("delivery guard", () => {
  it("parks an implement turn that delivers no outcome, naming the outcome", async () => {
    await runDispatchScenario({
      tasks: [task("task", { scope: ["task.txt"] })],
      script: (harness) => {
        // No edit: a branch with no diff gets no rescue, so the turn parks.
        harness.script((req) => fakeTurnResult(req, { text: "nothing" }));
        scriptStallLeave(harness, ["task"]);
        harness.script((req) => fakeTurnResult(req, { text: "still nothing" }));
      },
      assert: ({ dispatch, harness, records, state }) => {
        expect(dispatch.reason).toBe("boundary");
        expect(state.tasks.task!.status).toBe("parked");
        expect(causeText(state.tasks.task!.cause)).toContain(
          "no outcome after repair",
        );
        expect(harness.calls).toHaveLength(3);
        expect(harness.calls[1]!.prompt).toContain(
          "You are the implementer. Your turn settled no outcome and did not finish the task.",
        );
        expect(harness.calls[1]!.prompt).toContain(
          "no outcome written to the outcome path",
        );
        expect(
          records.filter((r) => r.slug === "task" && r.step === "review"),
        ).toEqual([]);
      },
    });
  }, 60_000);

  it("parks a review that delivers no verdict, naming the verdict", async () => {
    await runDispatchScenario({
      tasks: [task("task", { scope: ["task.txt"] })],
      script: (harness) => {
        harness.script((req, ctx) => {
          fs.writeFileSync(path.join(req.cwd!, "task.txt"), "v1\n", "utf8");
          ctx.writeOutcome(
            outcome({ summary: "v1", changeSummary: "add task.txt" }),
          );
          return fakeTurnResult(req);
        });
        harness.script((req, ctx) => {
          ctx.writeOutcome(
            outcome({ summary: "no verdict yet", changeSummary: "reviewing" }),
          );
          return fakeTurnResult(req);
        });
        harness.script((req, ctx) => {
          ctx.writeOutcome(
            outcome({
              summary: "still no verdict",
              changeSummary: "reviewing",
            }),
          );
          return fakeTurnResult(req);
        });
        scriptStallLeave(harness, ["task"]);
      },
      assert: ({ dispatch, harness, state }) => {
        expect(dispatch.reason).toBe("boundary");
        expect(state.tasks.task!.status).toBe("parked");
        expect(causeText(state.tasks.task!.cause)).toContain(
          "verdict is required",
        );
        expect(harness.calls).toHaveLength(5);
        expect(harness.calls[3]!.prompt).toContain(
          "You are the reviewer. Your turn did not deliver its verdict.",
        );
      },
    });
  }, 60_000);

  it("merges after the second repair delivers the implement outcome", async () => {
    await runDispatchScenario({
      tasks: [task("task", { scope: ["task.txt"], repairTurns: 2 })],
      script: (harness) => {
        harness.script((req) => {
          fs.writeFileSync(path.join(req.cwd!, "task.txt"), "v1\n", "utf8");
          return fakeTurnResult(req, { text: "nothing" });
        });
        harness.script((req) => fakeTurnResult(req, { text: "still nothing" }));
        harness.script((req, ctx) => {
          ctx.writeOutcome(
            outcome({ summary: "v1 recovered", changeSummary: "add task.txt" }),
          );
          return fakeTurnResult(req);
        });
        harness.script((req, ctx) => {
          ctx.writeOutcome(
            outcome({
              summary: "approved",
              verdict: "approve",
              changeSummary: "add task.txt",
            }),
          );
          return fakeTurnResult(req);
        });
      },
      assert: ({ dispatch, harness, records, state }) => {
        expect(dispatch.reason).toBe("boundary");
        expect(harness.calls).toHaveLength(5);
        expect(state.tasks.task!.status).toBe("merged");
        const implement = records.find(
          (r) => r.slug === "task" && r.step === "implement",
        )!;
        expect(implement.attempts).toHaveLength(3);
        expect(state.tasks.task!.turns).toBe(5);
      },
    });
  }, 60_000);

  it("honours a task repairTurns override of zero", async () => {
    await runDispatchScenario({
      tasks: [task("task", { scope: ["task.txt"], repairTurns: 0 })],
      script: (harness) => {
        // No edit: a branch with no diff gets no rescue, so the turn parks.
        harness.script((req) => fakeTurnResult(req, { text: "nothing" }));
        scriptStallLeave(harness, ["task"]);
      },
      assert: ({ dispatch, harness, state }) => {
        expect(dispatch.reason).toBe("boundary");
        expect(harness.calls).toHaveLength(2);
        expect(state.tasks.task!.status).toBe("parked");
        expect(causeText(state.tasks.task!.cause)).toContain("no outcome");
      },
    });
  }, 60_000);
});

describe("gate flake re-run", () => {
  /**
   * A bun-style red report longer than the `tail -25` the implementer used
   * live: the `(fail)` line sits above 30 detail lines, so a truncated run
   * loses the only line that names the failure.
   */
  it("re-runs a red gate once and merges with a gate-flake record when the re-run is green", async () => {
    const green = makeGateProbe("factory-flake-");
    const flaky = makeGateProbe("factory-flake-");
    try {
      await runDispatchScenario({
        repo: {
          gates: [
            { id: "green", command: greenCommand(green) },
            { id: "flaky", command: flakyCommand(flaky) },
          ],
        },
        tasks: [task("task", { scope: ["task.txt"] })],
        script: (harness) => {
          harness.script((req, ctx) => {
            fs.writeFileSync(path.join(req.cwd!, "task.txt"), "v1\n", "utf8");
            ctx.writeOutcome(
              outcome({ summary: "v1", changeSummary: "add task.txt" }),
            );
            return fakeTurnResult(req);
          });
          harness.script((req, ctx) => {
            ctx.writeOutcome(
              outcome({
                summary: "approved",
                verdict: "approve",
                changeSummary: "add task.txt",
              }),
            );
            return fakeTurnResult(req);
          });
        },
        assert: async ({ dispatch, harness, records, runtime, state }) => {
          expect(dispatch.reason).toBe("boundary");
          expect(state.tasks.task!.status).toBe("merged");
          // No fix turn: one implement turn, QA and the review.
          expect(harness.calls).toHaveLength(3);

          const checks = records.filter(
            (r) => r.slug === "task" && r.step === "checks",
          );
          expect(checks).toHaveLength(1);
          expect(checks[0]!.ok).toBe(true);
          expect(typeof checks[0]!.tree).toBe("string");

          const flakes = records.filter(
            (r) => r.slug === "task" && r.step === "gate-flake",
          );
          expect(flakes).toHaveLength(1);
          expect(causeText(flakes[0]!.cause)).toContain("flaky");
          expect(causeText(flakes[0]!.cause)).toContain("src/a.test.ts");
          expect(causeText(flakes[0]!.cause)).toContain("flaky test");

          // Only the red gate re-ran, and the merge skipped its gates on the
          // already-judged tree: flaky ran first + re-run, green ran checks.
          expect(runs(flaky)).toBe(2);
          expect(runs(green)).toBe(1);

          await writeMetrics(runtime.store, {
            iteration: 1,
            status: "in-progress",
            records,
          });
          const metrics = yaml.parse(
            (await runtime.store.readFile("metrics.yaml"))!,
          ) as GoalMetrics;
          expect(metrics.iterations[0]!.incidents.gateFlakes).toBe(1);
          expect(metrics.totals.incidents.gateFlakes).toBe(1);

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
          expect(summary).toContain("- gate flakes: 1");
        },
      });
    } finally {
      cleanupProbe(green);
      cleanupProbe(flaky);
    }
  }, 60_000);
});
