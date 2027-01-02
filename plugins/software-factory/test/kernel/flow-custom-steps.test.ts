import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { fakeTurnResult } from "../../src/harness/fake/index.js";
import { reduceTask } from "../../src/kernel/derive-task.js";
import type { FlowDefinition, StepRecord } from "../../src/kernel/types.js";
import { cause, checksRecord, rec, script, task } from "./helpers.js";
import { scriptSettler, whenTurn } from "./s2-helpers.js";
import { runDispatchScenario } from "./scenario-helpers.js";
import { integrated } from "./test-env.js";

function agentSteps(records: StepRecord[]): string[] {
  return records
    .filter((record) => record.slug === "task" && record.actor === "agent")
    .sort((a, b) => a.seq - b.seq)
    .map((record) => record.step);
}

describe("configured flow steps", () => {
  it("runs made-up step names and returns changes to changes.to", async () => {
    await runDispatchScenario({
      repo: {
        process: {
          flows: {
            "custom-flow": {
              steps: [
                {
                  id: "draft",
                  prompt: "implementer",
                  alias: "implementer",
                  schema: "implement",
                },
                {
                  id: "polish",
                  prompt: "implementer",
                  alias: "implementer",
                  schema: "implement",
                },
                {
                  id: "critique",
                  prompt: "reviewer",
                  alias: "reviewer",
                  review: true,
                  deliverable: "verdict",
                  changes: { max: 2, to: "polish" },
                },
              ],
            },
          },
        },
      },
      tasks: [task("task", { flow: "custom-flow" })],
      script: (harness) => {
        harness.script(
          (req, ctx) => {
            fs.writeFileSync(
              path.join(req.cwd!, "task.txt"),
              "draft\n",
              "utf8",
            );
            ctx.writeOutcome(
              integrated({ summary: "draft", changeSummary: "draft" }),
            );
            return fakeTurnResult(req);
          },
          { when: whenTurn({ step: "draft" }) },
        );
        for (const [index, content] of ["v1\n", "v2\n"].entries()) {
          harness.script(
            (req, ctx) => {
              fs.writeFileSync(
                path.join(req.cwd!, "task.txt"),
                content,
                "utf8",
              );
              ctx.writeOutcome(
                integrated({
                  summary: `polish ${index + 1}`,
                  changeSummary: `polish ${index + 1}`,
                }),
              );
              return fakeTurnResult(req);
            },
            { when: whenTurn({ step: "polish" }) },
          );
        }
        harness.script(
          (req, ctx) => {
            ctx.writeOutcome(
              integrated({
                summary: "1. task.txt:1 must say v2",
                verdict: "changes",
                changeSummary: "request v2",
              }),
            );
            return fakeTurnResult(req);
          },
          { when: whenTurn({ step: "critique" }) },
        );
        harness.script(
          (req, ctx) => {
            ctx.writeOutcome(
              integrated({
                summary: "approved",
                verdict: "approve",
                changeSummary: "approved",
              }),
            );
            return fakeTurnResult(req);
          },
          { when: whenTurn({ step: "critique" }) },
        );
      },
      assert: ({ records, state }) => {
        expect(state.tasks.task!.status).toBe("merged");
        expect(agentSteps(records)).toEqual([
          "draft",
          "polish",
          "critique",
          "polish",
          "critique",
        ]);
      },
    });
  });

  it("routes conflict and stuck signals to configured targets", () => {
    const flow: FlowDefinition = {
      steps: [
        {
          id: "craft",
          prompt: "implementer",
          alias: "implementer",
          schema: "implement",
        },
        {
          id: "check",
          prompt: "reviewer",
          alias: "reviewer",
          review: true,
          deliverable: "verdict",
        },
      ],
      on: {
        conflict: { id: "mender", prompt: "resolve", alias: "steward" },
        red: {
          id: "craft",
          prompt: "implementer",
          alias: "implementer",
          schema: "implement",
        },
        stuck: {
          id: "judge",
          prompt: "reviewer",
          alias: "reviewer",
          review: true,
          deliverable: "verdict",
          changes: { max: 2 },
        },
      },
    };
    const flowTask = task("a", { flow: "custom" });
    const crafted = rec(1, {
      step: "craft",
      tree: "t1",
      commit: "c1",
      outcome: integrated({ summary: "craft", changeSummary: "craft" }),
    });
    const approved = rec(2, {
      step: "check",
      tree: "t1",
      outcome: integrated({
        summary: "approved",
        verdict: "approve",
        changeSummary: "approved",
      }),
    });
    const conflict = script(3, {
      step: "merge",
      ok: false,
      cause: cause("conflict: task.txt"),
    });
    const conflicted = reduceTask(
      flowTask,
      [crafted, approved, conflict],
      flow,
    );
    expect(conflicted.phase).toBe("mender");
    expect(conflicted.resolving).toBe(true);
    expect(conflicted.pendingSignal).toBeUndefined();
    const resolved = reduceTask(
      flowTask,
      [
        crafted,
        approved,
        conflict,
        rec(4, {
          step: "mender",
          tree: "t2",
          commit: "c2",
          outcome: {
            status: "done",
            summary: "resolved",
            concerns: [],
            forward: [],
          },
        }),
      ],
      flow,
    );
    expect(resolved.resolving).toBeUndefined();
    expect(resolved.phase).toBe("checks");

    const red = checksRecord(2, [
      {
        name: "unit",
        ok: false,
        summary: "exit 1",
        output: "unit failed",
        fingerprint: "fp-unit",
        details: { findingSource: "log" },
      },
    ]);
    const signalled = reduceTask(flowTask, [crafted, red], flow);
    expect(signalled.phase).toBe("judge");
    expect(signalled.pendingSignal?.kind).toBe("gates");
    const granted = reduceTask(
      flowTask,
      [
        crafted,
        red,
        rec(3, {
          step: "judge",
          signalKind: "gates",
          outcome: integrated({
            summary: "grant a fix",
            verdict: "changes",
            changeSummary: "grant a fix",
          }),
        }),
      ],
      flow,
    );
    expect(granted.pendingSignal).toBeUndefined();
    expect(granted.phase).toBe("craft");

    // The configured stuck step answers only the charged reds, as the settler does.
    const mixedRed = checksRecord(2, [
      {
        name: "unit",
        ok: false,
        summary: "exit 1",
        output: "unit failed",
        fingerprint: "fp-unit",
        details: { findingSource: "log" },
        attribution: "new",
      },
      {
        name: "lint",
        ok: false,
        summary: "exit 1",
        output: "lint failed",
        fingerprint: "fp-lint",
        details: { findingSource: "log" },
        attribution: "inherited",
      },
    ]);
    const judged = reduceTask(
      flowTask,
      [
        crafted,
        mixedRed,
        rec(3, {
          step: "judge",
          signalKind: "gates",
          outcome: integrated({
            summary: "unit is flaky",
            verdict: "approve",
            changeSummary: "unit is flaky",
            gateAdjudications: [
              { gate: "unit", disposition: "flaky", evidence: "passes alone" },
            ],
          }),
        }),
      ],
      flow,
    );
    expect(judged.pendingSignal).toBeUndefined();
    expect(judged.phase).toBe("check");
  });

  it("routes a red gate to the configured red target", async () => {
    await runDispatchScenario({
      repo: {
        gates: [{ id: "fixed", command: "test -f fixed.txt" }],
        process: {
          flows: {
            "red-flow": {
              steps: [
                {
                  id: "draft",
                  prompt: "implementer",
                  alias: "implementer",
                  schema: "implement",
                },
                {
                  id: "patch",
                  prompt: "implementer",
                  alias: "implementer",
                  schema: "implement",
                },
                {
                  id: "review",
                  prompt: "reviewer",
                  alias: "reviewer",
                  review: true,
                  deliverable: "verdict",
                },
              ],
              on: { red: "patch" },
            },
          },
        },
      },
      tasks: [task("task", { flow: "red-flow" })],
      script: (harness) => {
        harness.script(
          (req, ctx) => {
            fs.writeFileSync(
              path.join(req.cwd!, "task.txt"),
              "draft\n",
              "utf8",
            );
            ctx.writeOutcome(
              integrated({ summary: "draft", changeSummary: "draft" }),
            );
            return fakeTurnResult(req);
          },
          { when: whenTurn({ step: "draft" }) },
        );
        harness.script(
          (req, ctx) => {
            fs.writeFileSync(path.join(req.cwd!, "task.txt"), "v1\n", "utf8");
            ctx.writeOutcome(
              integrated({ summary: "patch 1", changeSummary: "patch 1" }),
            );
            return fakeTurnResult(req);
          },
          { when: whenTurn({ step: "patch" }) },
        );
        scriptSettler(harness, {
          summary: "grant the gate fix",
          verdict: "changes",
        });
        harness.script(
          (req, ctx) => {
            fs.writeFileSync(
              path.join(req.cwd!, "fixed.txt"),
              "fixed\n",
              "utf8",
            );
            ctx.writeOutcome(
              integrated({ summary: "patch 2", changeSummary: "patch 2" }),
            );
            return fakeTurnResult(req);
          },
          { when: whenTurn({ step: "patch" }) },
        );
        harness.script(
          (req, ctx) => {
            ctx.writeOutcome(
              integrated({
                summary: "approved",
                verdict: "approve",
                changeSummary: "approved",
              }),
            );
            return fakeTurnResult(req);
          },
          { when: whenTurn({ step: "review" }) },
        );
      },
      assert: ({ records, state }) => {
        expect(state.tasks.task!.status).toBe("merged");
        expect(agentSteps(records)).toEqual([
          "draft",
          "patch",
          "stopped-task-settler",
          "patch",
          "review",
        ]);
      },
    });
  });
});
