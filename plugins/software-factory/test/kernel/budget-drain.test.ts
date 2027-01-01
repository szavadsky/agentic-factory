import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  emptyUsage,
  fakeTurnIdentity,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { iterationMetrics } from "../../src/kernel/metrics.js";
import { loadPriceTable } from "../../src/kernel/openrouter.js";
import { writeIterationSummary } from "../../src/kernel/summary.js";
import { cause, task } from "./helpers.js";
import { runDispatchScenario } from "./scenario-helpers.js";
import { outcome } from "./test-env.js";

describe("iteration USD brake", () => {
  registerIterationUSDBrakePart1();
  registerIterationUSDBrakePart2();
  registerIterationUSDBrakePart3();
  registerIterationUSDBrakePart4();
  registerIterationUSDBrakePart5();
});

function registerIterationUSDBrakePart1(): void {
  it("drains when priced spend crosses the limit, finishes started work and reports the blind turns", async () => {
    await runDispatchScenario({
      repo: {
        limits: { iterationUsd: 1 },
      },
      tasks: [task("a", { scope: ["a.txt"] }), task("b", { scope: ["b.txt"] })],
      script: (harness) => {
        harness.script((req, ctx) => {
          fs.writeFileSync(path.join(req.cwd!, "a.txt"), "a\n", "utf8");
          ctx.writeOutcome(
            outcome({
              ending: { ending: "integrate" },
              summary: "a implemented",
              changeSummary: "add a.txt",
            }),
          );
          return fakeTurnResult(req, { usage: { costUsd: 0.7 } });
        });
        harness.script((req, ctx) => {
          ctx.writeOutcome(
            outcome({
              ending: { ending: "integrate" },
              summary: "a approved",
              verdict: "approve",
              changeSummary: "add a.txt",
            }),
          );
          return fakeTurnResult(req, { usage: { costUsd: 0.2 } });
        });
      },
      prime: async (runtime) => {
        await runtime.store.appendRecord(
          {
            iteration: 1,
            step: "architect",
            round: 1,
            actor: "agent",
            alias: "architect",
            model: { id: "fake-architect" },
          },
          {
            stop: { kind: "done" },
            usage: { ...emptyUsage(), costUsd: 0.4 },
            outcome: outcome({ summary: "go", decision: "continue" }),
          },
        );
        await runtime.store.appendRecord(
          {
            iteration: 1,
            step: "pm",
            round: 1,
            actor: "agent",
            alias: "pm",
            model: { id: "fake-pm" },
          },
          {
            stop: { kind: "done" },
            usage: emptyUsage(),
            outcome: outcome({ summary: "filed" }),
          },
        );
      },
      assert: async ({ dispatch, harness, records, runtime, state }) => {
        expect(dispatch.reason).toBe("drained");
        expect(dispatch.cause).toEqual(
          cause("budget: iteration USD limit $1.0000 reached (spent $1.1000)"),
        );
        // a's QA and review ran after the brake fired: started work finishes,
        // b never starts.
        expect(harness.calls.length).toBe(3);

        expect(state.tasks.a!.status).toBe("merged");
        expect(state.tasks.b!.status).toBe("ready");
        expect(state.tasks.b!.cause).toBeUndefined();
        expect(state.tasks.b!.turns).toBe(0);
        expect(records.filter((r) => r.slug === "b")).toEqual([]);

        await writeIterationSummary(runtime.store, {
          iteration: 1,
          state,
          records,
          status: "in-progress",
          cause: dispatch.cause,
          prices: await loadPriceTable(runtime.priceSource),
        });
        const text = fs.readFileSync(
          path.join(runtime.store.goalDir, "iterations/1/summary.md"),
          "utf8",
        );
        // The PM turn is fully unpriced; implement and QA compactions have no OpenRouter entry, so each counts blind too. The final review has no later call to reuse its session, so it does not compact.
        expect(text).toContain(
          "- budget: iteration USD limit $1.0000 reached (spent $1.1000); brake blind for 3 unpriced turns",
        );
        expect(text).not.toContain("boundary: budget");
      },
    });
  });

  it("counts every reported attempt toward the USD brake, equal to the metrics figure", async () => {
    await runDispatchScenario({
      repo: {
        limits: { iterationUsd: 1 },
        priceTable: {
          "retry/model": {
            input: 4,
            cachedInput: 0.2,
            output: 20,
            reasoning: 20,
          },
        },
      },
      tasks: [task("a", { scope: ["a.txt"] })],
      // No scripted turns: the priced spend under test is the primed record.
      script: () => {},
      prime: async (runtime) => {
        // A turn that retried onto another model: the harness priced one call,
        // OpenRouter prices the other. `usage` repeats only the last call, so
        // counting it as well would double that call.
        await runtime.store.appendRecord(
          {
            iteration: 1,
            step: "architect",
            round: 1,
            actor: "agent",
            alias: "architect",
            model: { id: "retry/model" },
          },
          {
            stop: { kind: "done" },
            usage: { ...emptyUsage(), in: 1_000_000 },
            attempts: [
              {
                model: { id: "mystery/model" },
                stop: { kind: "infra", cause: "quota" },
                usage: { ...emptyUsage(), costUsd: 0.5 },
              },
              {
                model: { id: "retry/model" },
                stop: { kind: "done" },
                usage: { ...emptyUsage(), in: 1_000_000 },
              },
            ],
            outcome: outcome({ summary: "go", decision: "continue" }),
          },
        );
      },
      assert: async ({ dispatch, records, runtime }) => {
        const metrics = iterationMetrics(
          1,
          "in-progress",
          records,
          {},
          0,
          await loadPriceTable(runtime.priceSource),
        );

        expect(metrics.usage.costUsd).toBeCloseTo(4.5, 10);
        expect(dispatch.reason).toBe("drained");
        expect(dispatch.cause).toEqual(
          cause("budget: iteration USD limit $1.0000 reached (spent $4.5000)"),
        );
      },
    });
  });
}

function registerIterationUSDBrakePart2(): void {
  it("ignores priced spend from earlier iterations", async () => {
    await runDispatchScenario({
      repo: {
        limits: { iterationUsd: 1 },
      },
      tasks: [task("a", { scope: ["a.txt"] }), task("b", { scope: ["b.txt"] })],
      iteration: 2,
      script: (harness) => {
        for (let i = 0; i < 4; i += 1) {
          harness.script((req, ctx) => {
            const slug = path.basename(req.cwd!);
            if (fakeTurnIdentity(req).step === "review") {
              ctx.writeOutcome(
                outcome({
                  ending: { ending: "integrate" },
                  summary: `${slug} review`,
                  verdict: "approve",
                  changeSummary: `add ${slug}.txt`,
                }),
              );
            } else {
              fs.writeFileSync(
                path.join(req.cwd!, `${slug}.txt`),
                `${slug}\n`,
                "utf8",
              );
              ctx.writeOutcome(
                outcome({
                  ending: { ending: "integrate" },
                  summary: `${slug} implemented`,
                  changeSummary: `add ${slug}.txt`,
                }),
              );
            }
            return fakeTurnResult(req, { usage: emptyUsage() });
          });
        }
      },
      prime: async (runtime) => {
        // The previous iteration spent far past the brake; the new one starts clean.
        await runtime.store.appendRecord(
          {
            iteration: 1,
            step: "pm",
            round: 1,
            actor: "agent",
            alias: "pm",
            model: { id: "fake-pm" },
          },
          {
            stop: { kind: "done" },
            usage: { ...emptyUsage(), costUsd: 5 },
            outcome: outcome({ summary: "filed" }),
          },
        );
      },
      assert: ({ dispatch, harness, state }) => {
        expect(dispatch.reason).toBe("boundary");
        expect(dispatch.cause).toBeUndefined();
        expect(harness.calls.length).toBe(6);
        expect(state.tasks.a!.status).toBe("merged");
        expect(state.tasks.b!.status).toBe("merged");
      },
    });
  });
}

function registerIterationUSDBrakePart3(): void {
  it("prices harness-silent turns from the price cache and reports no blind turns", async () => {
    await runDispatchScenario({
      repo: {
        limits: { iterationUsd: 1 },
        priceTable: {
          "fake-implementer": {
            input: 1,
            cachedInput: 0,
            output: 0,
            reasoning: 0,
          },
          "fake-reviewer": {
            input: 1,
            cachedInput: 0,
            output: 0,
            reasoning: 0,
          },
        },
      },
      tasks: [task("a", { scope: ["a.txt"] }), task("b", { scope: ["b.txt"] })],
      script: (harness) => {
        harness.script((req, ctx) => {
          fs.writeFileSync(path.join(req.cwd!, "a.txt"), "a\n", "utf8");
          ctx.writeOutcome(
            outcome({
              ending: { ending: "integrate" },
              summary: "a implemented",
              changeSummary: "add a.txt",
            }),
          );
          return fakeTurnResult(req, { usage: { in: 1_000_000 } });
        });
        harness.script((req, ctx) => {
          ctx.writeOutcome(
            outcome({
              ending: { ending: "integrate" },
              summary: "a approved",
              verdict: "approve",
              changeSummary: "add a.txt",
            }),
          );
          return fakeTurnResult(req, { usage: { in: 100_000 } });
        });
      },
      assert: async ({ dispatch, harness, records, runtime, state }) => {
        expect(dispatch.reason).toBe("drained");
        // $1.00 of OpenRouter-priced input crossed the $1 brake; QA and review finished.
        expect(dispatch.cause).toEqual(
          cause("budget: iteration USD limit $1.0000 reached (spent $1.0000)"),
        );
        expect(harness.calls.length).toBe(3);

        expect(state.tasks.a!.status).toBe("merged");
        expect(state.tasks.b!.status).toBe("ready");

        await writeIterationSummary(runtime.store, {
          iteration: 1,
          state,
          records,
          status: "in-progress",
          cause: dispatch.cause,
          prices: await loadPriceTable(runtime.priceSource),
        });
        const text = fs.readFileSync(
          path.join(runtime.store.goalDir, "iterations/1/summary.md"),
          "utf8",
        );
        expect(text).toContain(
          "- budget: iteration USD limit $1.0000 reached (spent $1.0000); brake blind for 1 unpriced turn",
        );
      },
    });
  });
}

function registerIterationUSDBrakePart4(): void {
  it("treats an unpriced turn as $0 and does not trip the brake", async () => {
    await runDispatchScenario({
      repo: {
        limits: { iterationUsd: 0.01 },
      },
      tasks: [task("task", { scope: ["task.txt"] })],
      script: (harness) => {
        harness.script((req, ctx) => {
          fs.writeFileSync(path.join(req.cwd!, "task.txt"), "task\n", "utf8");
          ctx.writeOutcome(
            outcome({
              ending: { ending: "integrate" },
              summary: "implemented",
              changeSummary: "add task.txt",
            }),
          );
          return fakeTurnResult(req, {
            usage: { in: 5_000_000, out: 1_000_000 },
          });
        });
        harness.script((req, ctx) => {
          ctx.writeOutcome(
            outcome({
              ending: { ending: "integrate" },
              summary: "approved",
              verdict: "approve",
              changeSummary: "add task.txt",
            }),
          );
          return fakeTurnResult(req, { usage: { in: 2_000_000 } });
        });
      },
      assert: ({ dispatch, state }) => {
        expect(dispatch.reason).toBe("boundary");
        expect(dispatch.cause).toBeUndefined();
        expect(state.tasks.task!.status).toBe("merged");
      },
    });
  });
}

function registerIterationUSDBrakePart5(): void {
  it("leaves dispatch unchanged when no limit is configured", async () => {
    await runDispatchScenario({
      repo: {},
      tasks: [task("a", { scope: ["a.txt"] }), task("b", { scope: ["b.txt"] })],
      script: (harness) => {
        for (let i = 0; i < 4; i += 1) {
          harness.script((req, ctx) => {
            const slug = path.basename(req.cwd!);
            if (fakeTurnIdentity(req).step === "review") {
              ctx.writeOutcome(
                outcome({
                  ending: { ending: "integrate" },
                  summary: `${slug} review`,
                  verdict: "approve",
                  changeSummary: `add ${slug}.txt`,
                }),
              );
            } else {
              fs.writeFileSync(
                path.join(req.cwd!, `${slug}.txt`),
                `${slug}\n`,
                "utf8",
              );
              ctx.writeOutcome(
                outcome({
                  ending: { ending: "integrate" },
                  summary: `${slug} implemented`,
                  changeSummary: `add ${slug}.txt`,
                }),
              );
            }
            return fakeTurnResult(req, { usage: { costUsd: 5 } });
          });
        }
      },
      assert: ({ dispatch, state }) => {
        expect(dispatch.reason).toBe("boundary");
        expect(state.tasks.a!.status).toBe("merged");
        expect(state.tasks.b!.status).toBe("merged");
      },
    });
  });
}
