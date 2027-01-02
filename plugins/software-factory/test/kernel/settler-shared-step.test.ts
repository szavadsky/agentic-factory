import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  recordFacts,
  startedMeta,
} from "../../src/cli/commands/validate-record.js";
import { fakeTurnResult } from "../../src/harness/fake/index.js";
import { gateAdjudicationDecision } from "../../src/kernel/gate-adjudication.js";
import { processStepOutcomeContract } from "../../src/kernel/outcome.js";
import { taskOutputKindForStep } from "../../src/kernel/output-kind.js";
import type {
  FlowDefinition,
  KernelRuntime,
  StepRecord,
} from "../../src/kernel/types.js";
import { unresolvedVerdictEdit } from "../../src/kernel/verdict-edit.js";
import { checksRecord, processConfig, rec, task } from "./helpers.js";
import { whenTurn } from "./s2-helpers.js";
import { runDispatchScenario } from "./scenario-helpers.js";
import { integrated } from "./test-env.js";

const implement = {
  id: "implement",
  prompt: "implementer",
  alias: "implementer",
  schema: "implement",
};
const review = {
  id: "review",
  prompt: "reviewer",
  alias: "reviewer",
  review: true,
  deliverable: "verdict" as const,
  changes: { max: 1 },
};
const stuckOn = (stuck: FlowDefinition["steps"][number]): FlowDefinition => ({
  steps: [implement, review],
  on: { stuck },
});

const approval = integrated({
  summary: "approved",
  verdict: "approve",
  changeSummary: "approved",
});

const changes = integrated({
  summary: "1. task.txt:1 needs work",
  verdict: "changes",
  changeSummary: "request work",
});

/** What `factory validate` takes as each record's last call. */
async function validatedLastCalls(
  records: readonly StepRecord[],
  { recordsDir, runtime }: { recordsDir: string; runtime: KernelRuntime },
): Promise<boolean[]> {
  const flow = runtime.configs.process.flows.shared!;
  const names = fs.readdirSync(recordsDir);
  return Promise.all(
    records.map(async (record) => {
      const prefix = `${String(record.seq).padStart(5, "0")}-`;
      const name = names.find((entry) => entry.startsWith(prefix))!;
      const outcome = path.join(recordsDir, name, "outcome.yaml");
      const stepConfig = record.signalKind
        ? flow.on!.stuck
        : flow.steps.find((step) => step.id === record.step);
      const facts = await recordFacts(
        outcome,
        startedMeta(outcome),
        record.step,
        stepConfig,
        flow.steps,
        false,
        runtime.configs.process,
      );
      return facts.lastCall;
    }),
  );
}

describe("a stuck target that is also a flow step", () => {
  it("takes a settler turn only for a signal, outside the step's own change budget", async () => {
    await runDispatchScenario({
      repo: { process: { flows: { shared: stuckOn(review) } } },
      tasks: [task("task", { flow: "shared", scope: ["task.txt"] })],
      script: (harness) => {
        let implemented = 0;
        harness.script(
          (req, ctx) => {
            implemented += 1;
            // Two empty turns raise the signal; the fix turns then write.
            if (implemented > 2) {
              fs.writeFileSync(
                path.join(req.cwd!, "task.txt"),
                `v${implemented}\n`,
                "utf8",
              );
            }
            ctx.writeOutcome(
              integrated({ summary: "work", changeSummary: "work" }),
            );
            return fakeTurnResult(req);
          },
          { when: whenTurn({ step: "implement" }), fallback: true },
        );
        let reviewed = 0;
        harness.script(
          (req, ctx) => {
            reviewed += 1;
            ctx.writeOutcome(reviewed > 2 ? approval : changes);
            return fakeTurnResult(req);
          },
          { when: whenTurn({ step: "review" }), fallback: true },
        );
      },
      assert: async ({ records, state, recordsDir, runtime }) => {
        expect(state.tasks.task!.status).toBe("merged");
        expect(
          records
            .filter((record) => record.step === "review")
            .map((record) => record.signalKind),
        ).toEqual(["empty-diff", undefined, undefined]);
        const reviews = records.filter((record) => record.step === "review");
        expect(
          await validatedLastCalls(reviews, { recordsDir, runtime }),
        ).toEqual([false, false, true]);
      },
    });
  });

  it.each([
    [
      "a target-only judge",
      {
        id: "judge",
        prompt: "reviewer",
        alias: "reviewer",
        changes: { max: 1 },
      },
    ],
    ["the implement step", { ...implement, changes: { max: 1 } }],
  ])(
    "counts the calls of %s, no review step, up to its last one",
    async (_, stuck) => {
      await runDispatchScenario({
        repo: { process: { flows: { shared: stuckOn(stuck) } } },
        tasks: [task("task", { flow: "shared", scope: ["task.txt"] })],
        script: (harness) => {
          const work = integrated({
            summary: "no work",
            changeSummary: "no work",
          });
          let settled = 0;
          // The second settler call is the last: its `changes` is refused and
          // the repair turn approves.
          const settle = () => (++settled < 3 ? changes : approval);
          let implemented = 0;
          harness.script(
            (req, ctx) => {
              implemented += 1;
              // Two empty turns raise each signal; a shared implement target
              // answers it on the next call.
              const answering =
                stuck.id === "implement" &&
                (implemented === 3 || implemented >= 6);
              ctx.writeOutcome(answering ? settle() : work);
              return fakeTurnResult(req);
            },
            { when: whenTurn({ step: "implement" }), fallback: true },
          );
          harness.script(
            (req, ctx) => {
              ctx.writeOutcome(settle());
              return fakeTurnResult(req);
            },
            { when: whenTurn({ step: "judge" }), fallback: true },
          );
          harness.script(
            (req, ctx) => {
              ctx.writeOutcome(approval);
              return fakeTurnResult(req);
            },
            { when: whenTurn({ step: "review" }), fallback: true },
          );
        },
        assert: async ({ records, state, recordsDir, runtime }) => {
          const answers = records.filter((record) => record.signalKind);
          expect(
            answers.map((record) => [record.step, record.outcome?.verdict]),
          ).toEqual([
            [stuck.id, "changes"],
            [stuck.id, "approve"],
          ]);
          expect(state.tasks.task!.status).toBe("finished");
          expect(
            await validatedLastCalls(answers, { recordsDir, runtime }),
          ).toEqual([false, true]);
        },
      });
    },
  );

  it("does not read the step's ordinary turns as settler turns", () => {
    const flow = stuckOn(implement);
    const turn = (seq: number, step: string, tree: string): StepRecord =>
      rec(seq, { step, tree, outcome: approval });
    const ordinary = [
      turn(1, "implement", "t1"),
      turn(2, "review", "t1"),
      turn(3, "implement", "t2"),
    ];
    expect(unresolvedVerdictEdit(ordinary, flow)).toBeUndefined();
    const settled = {
      ...turn(4, "implement", "t3"),
      signalKind: "gates",
    };
    expect(unresolvedVerdictEdit([...ordinary, settled], flow)).toMatchObject({
      seq: 4,
      priorTree: "t2",
    });
  });

  it("leaves an inherited red uncovered by an ordinary review turn", () => {
    const red = {
      ok: false,
      summary: "exit 1",
      output: "failed",
      details: { findingSource: "log" },
    };
    const checks = checksRecord(1, [
      { ...red, name: "unit", fingerprint: "fp-unit" },
      {
        ...red,
        name: "lint",
        fingerprint: "fp-lint",
        attribution: "inherited",
      },
    ]);
    const approved = rec(2, {
      step: "review",
      outcome: {
        ...approval,
        gateAdjudications: [
          { gate: "unit", disposition: "flaky", evidence: "passes alone" },
        ],
      },
    });
    const covered = (record: StepRecord): boolean =>
      gateAdjudicationDecision([checks, record], record).coverage.covered;
    expect(covered(approved)).toBe(false);
    expect(covered({ ...approved, signalKind: "gates" })).toBe(true);
  });
});

describe("the settler's outcome contract", () => {
  const judge = { ...implement, id: "judge" };
  const contractFor = (
    stuck: FlowDefinition["steps"][number],
    settlerTurn?: boolean,
  ) =>
    processStepOutcomeContract(
      stuck.id,
      { ...processConfig(), flows: { shared: stuckOn(stuck) } },
      settlerTurn,
    );

  it("is a verdict for a target-only stuck step, from config alone", () => {
    expect(contractFor(judge)).toMatchObject({
      output: "settler",
      extraFields: [],
    });
  });

  it("is the step's own for a listed step unless the turn answers a signal", () => {
    expect(contractFor(implement).output).toBe("implement");
    expect(contractFor(implement, true).output).toBe("settler");
  });

  it("accepts a verdict whatever schema the target step declares", () => {
    const kind = taskOutputKindForStep(implement, undefined, {
      role: "settler",
    });
    expect(kind.schema.parse(approval)).toMatchObject({ verdict: "approve" });
  });
});
