import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { recordedConcernId } from "../../src/core/concerns.js";
import {
  FakeHarness,
  fakeTurnIdentity,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { concernHistoryPack } from "../../src/kernel/concern-history.js";
import {
  deriveConcerns,
  undisposedConcerns,
} from "../../src/kernel/concern-dispositions.js";
import { derive } from "../../src/kernel/derive.js";
import { runDispatch } from "../../src/kernel/dispatch.js";
import { promptVars } from "../../src/kernel/flow-context-vars.js";
import { simpleUpscopeConcernIds } from "../../src/kernel/follow-up-review.js";
import { offeredOutcomeSchema } from "../../src/kernel/invocation-schema.js";
import { OUTCOME_SCHEMAS } from "../../src/kernel/outcome-schemas.js";
import { parseOutcomeDetailed } from "../../src/kernel/outcome.js";
import {
  concernDismissalFindings,
  simpleUpscopeAsk,
} from "../../src/kernel/simple-upscope.js";
import { spikeReportPath } from "../../src/kernel/spike-report-ref.js";
import {
  addFollowUp,
  FOLLOW_UP_ALIASES as ALIASES,
  seedConcern,
} from "./follow-ups-judged-helpers.js";
import { rec, task } from "./helpers.js";
import { promptWithFolder } from "./launch-folder-helpers.js";
import { writeFileTurn } from "./plan-check-helpers.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  setupFlowRepo,
  whenTurn,
  writeTask,
} from "./s2-helpers.js";
import { outcome } from "./test-env.js";

function raiseUpscope(text: string): string {
  return recordedConcernId({ kind: "upscope", text });
}

describe("simple upscope first-step prompt and schema", () => {
  it("carries the marked concern id to the first step and offers dismissal only there", async () => {
    const { repo, goal } = setupFlowRepo({ aliases: ALIASES });
    const harness = new FakeHarness({ id: "fake" });
    const runtime = await makeRuntime(repo, goal, { fake: harness });
    try {
      const upscopeId = await seedConcern(
        runtime,
        "seed",
        "upscope",
        "small helper",
      );
      const records = await runtime.store.listRecords();
      const marked = task("simple-u", {
        flow: "implement-review",
        source: "concern: 1",
        milestone: "m1",
        concerns: [upscopeId],
        simpleUpscope: true,
      });
      const flow = runtime.configs.process.flows["implement-review"]!;
      const vars = promptVars(
        runtime,
        marked,
        "/wt",
        records,
        1,
        flow,
        undefined,
        "implement",
        undefined,
        [marked],
      );
      expect(vars.simple_upscope).toContain(upscopeId);
      expect(vars.outcome_schema).toContain("concernDismissals");

      // Later steps and unmarked tasks receive neither the ask nor the offer.
      for (const [stepId, taskFile] of [
        ["review", marked],
        ["implement", task("plain", { concerns: [upscopeId] })],
      ] as const) {
        const other = promptVars(
          runtime,
          taskFile,
          "/wt",
          records,
          1,
          flow,
          undefined,
          stepId,
          undefined,
          [taskFile],
        );
        expect(other.simple_upscope).toBe("");
        expect(other.outcome_schema).not.toContain("concernDismissals");
      }

      const offered = offeredOutcomeSchema(OUTCOME_SCHEMAS.implement, {
        prompt: "implementer",
        output: "implement",
        isTaskStep: true,
        taskKind: "development",
        extraFields: ["changeSummary", "cicdConcern", "concernDismissals"],
      });
      expect(Object.hasOwn(offered.shape, "concernDismissals")).toBe(true);
      const plain = offeredOutcomeSchema(OUTCOME_SCHEMAS.implement, {
        prompt: "implementer",
        output: "implement",
        isTaskStep: true,
        taskKind: "development",
        extraFields: ["changeSummary", "cicdConcern"],
      });
      expect(Object.hasOwn(plain.shape, "concernDismissals")).toBe(false);
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("rejects dismissals outside the task's offered simple upscope ids", () => {
    const parsed = parseOutcomeDetailed(
      [
        "ending:",
        "  ending: no-commit",
        "  why: already-done",
        "  note: not valid",
        "summary: not valid",
        "concernDismissals:",
        "  - id: wrong-id",
        "    reason: already handled",
      ].join("\n"),
      OUTCOME_SCHEMAS.implement,
    );
    expect(parsed.outcome.concernDismissals).toEqual([
      { id: "wrong-id", reason: "already handled" },
    ]);
    expect(concernDismissalFindings(parsed.outcome, ["real-id"])).toEqual([
      'unknown simple upscope concern id "wrong-id": the task cites real-id',
    ]);
    expect(concernDismissalFindings(parsed.outcome, [])).toEqual([
      "concernDismissals is only offered to the first step of a task marked simpleUpscope",
    ]);
    expect(concernDismissalFindings(parsed.outcome, ["wrong-id"])).toEqual([]);
    expect(
      concernDismissalFindings(
        {
          concernDismissals: [
            { id: "real-id", reason: "one" },
            { id: "real-id", reason: "two" },
          ],
        },
        ["real-id"],
      ),
    ).toEqual(['duplicate concernDismissals entry for "real-id"']);
  });
});

describe("simple upscope dismissal dispositions", () => {
  it("dismisses only the named concern, records its reason and follows the reopen rule", () => {
    const firstText = "unused helper";
    const secondText = "second cleanup";
    const first = raiseUpscope(firstText);
    const second = raiseUpscope(secondText);
    const tasks = [
      task("alpha"),
      task("larger", {
        source: "concern: 1",
        milestone: "m1",
        concerns: [first, second],
        simpleUpscope: true,
      }),
    ];
    const dismiss = rec(3, {
      slug: "larger",
      step: "implement",
      outcome: outcome({
        ending: { ending: "integrate" },
        summary: "larger work",
        concernDismissals: [
          { id: first, reason: "not valid: already handled in src/a.ts" },
        ],
      }),
    });
    const records = [
      rec(1, {
        slug: "alpha",
        step: "implement",
        outcome: outcome({
          ending: { ending: "integrate" },
          summary: "raised",
          concerns: [{ kind: "upscope", text: firstText }],
        }),
      }),
      rec(2, {
        slug: "alpha",
        step: "implement",
        outcome: outcome({
          ending: { ending: "integrate" },
          summary: "raised",
          concerns: [{ kind: "upscope", text: secondText }],
        }),
      }),
      dismiss,
    ];
    const derived = deriveConcerns(records, { tasks });
    expect(derived.dispositions.get(first)).toMatchObject({
      kind: "dismissed",
      seq: 3,
      reason: "not valid: already handled in src/a.ts",
    });
    expect(derived.dispositions.get(second)).toMatchObject({
      kind: "task",
      slug: "larger",
    });
    expect(undisposedConcerns(records, tasks).map((c) => c.id)).not.toContain(
      first,
    );
    expect(
      concernHistoryPack(records, { tasks }).decided.find(
        (entry) => entry.id === first,
      ),
    ).toMatchObject({
      decision: "dismissed",
      reason: "not valid: already handled in src/a.ts",
    });

    const sameAgain = [
      ...records,
      rec(4, {
        slug: "beta",
        step: "implement",
        outcome: outcome({
          ending: { ending: "integrate" },
          summary: "same",
          concerns: [{ kind: "upscope", text: firstText }],
        }),
      }),
    ];
    expect(
      deriveConcerns(sameAgain, { tasks }).dispositions.get(first),
    ).toMatchObject({ kind: "dismissed" });
    const newEvidence = [
      ...sameAgain,
      rec(5, {
        slug: "beta",
        step: "implement",
        outcome: outcome({
          ending: { ending: "integrate" },
          summary: "new",
          concerns: [
            { kind: "upscope", text: firstText, evidence: "src/new.ts:1" },
          ],
        }),
      }),
    ];
    const reopened = deriveConcerns(newEvidence, { tasks });
    expect(reopened.dispositions.get(first)?.kind).not.toBe("dismissed");
    expect(reopened.concerns.get(first)?.earlier).toMatchObject({
      kind: "dismissed",
      reason: "not valid: already handled in src/a.ts",
    });
  });

  it("leaves non-upscope and second-upscope citations without a simple ask", () => {
    const first = raiseUpscope("first");
    const risk = recordedConcernId({ kind: "risk", text: "leak" });
    const second = raiseUpscope("second");
    const records = [
      rec(1, {
        slug: "alpha",
        step: "implement",
        outcome: outcome({
          ending: { ending: "integrate" },
          summary: "raised",
          concerns: [{ kind: "upscope", text: "first" }],
        }),
      }),
      rec(2, {
        slug: "alpha",
        step: "implement",
        outcome: outcome({
          ending: { ending: "integrate" },
          summary: "raised",
          concerns: [{ kind: "risk", text: "leak" }],
        }),
      }),
      rec(3, {
        slug: "first-u",
        step: "implement",
        outcome: outcome({
          ending: { ending: "integrate" },
          summary: "raised",
          concerns: [{ kind: "upscope", text: "second" }],
        }),
      }),
    ];
    const firstTask = task("first-u", {
      flow: "just-implement",
      source: "concern: 1",
      concerns: [first],
      simpleUpscope: true,
    });
    const secondTask = task("second-u", {
      flow: "just-implement",
      source: "concern: 1",
      concerns: [second],
      simpleUpscope: true,
    });
    const riskTask = task("risk-u", {
      flow: "just-implement",
      source: "concern: 1",
      concerns: [risk],
      simpleUpscope: true,
    });
    const tasks = [firstTask, secondTask, riskTask];
    expect(simpleUpscopeConcernIds(firstTask, tasks, records)).toEqual([first]);
    expect(simpleUpscopeAsk(firstTask, tasks, records)).toContain(first);
    expect(simpleUpscopeConcernIds(secondTask, tasks, records)).toEqual([]);
    expect(simpleUpscopeAsk(secondTask, tasks, records)).toBe("");
    expect(simpleUpscopeConcernIds(riskTask, tasks, records)).toEqual([]);
  });
});

describe("simple upscope dismissal in dispatch", () => {
  it("repairs a wrong concern id, records the dismissal, ends already done and starts dependents", async () => {
    const { repo, goal } = setupFlowRepo({ aliases: ALIASES });
    const harness = new FakeHarness({ id: "fake" });
    const runtime = await makeRuntime(repo, goal, { fake: harness });
    try {
      const upscopeId = await seedConcern(
        runtime,
        "seed",
        "upscope",
        "small helper",
      );
      await addFollowUp(runtime, "simple-u", upscopeId, {
        kind: "spike",
        simpleUpscope: true,
      });
      await writeTask(
        runtime,
        task("after-u", {
          kind: "spike",
          flow: "just-implement",
          deps: ["simple-u"],
        }),
      );

      let simpleInitialPrompt = "";
      let simpleRepairPrompt = "";
      let simpleCalls = 0;
      const ran: string[] = [];
      harness.script(
        (req, ctx) => {
          const id = fakeTurnIdentity(req);
          const slug = id.slug ?? "";
          ran.push(slug);
          if (slug === "simple-u") {
            simpleCalls += 1;
            if (simpleCalls === 1) {
              simpleInitialPrompt = promptWithFolder(req);
            } else {
              simpleRepairPrompt = promptWithFolder(req);
            }
            ctx.writeOutcome(
              outcome({
                ending: {
                  ending: "no-commit",
                  why: "already-done",
                  note:
                    simpleCalls === 1
                      ? "not valid"
                      : "already handled in src/helper.ts",
                },
                summary: "not valid",
                concernDismissals: [
                  {
                    id: simpleCalls === 1 ? "wrong-id" : upscopeId,
                    reason: "not valid: already handled in src/helper.ts",
                  },
                ],
              }),
            );
            return fakeTurnResult(req);
          }
          fs.mkdirSync(
            path.dirname(path.join(req.cwd!, spikeReportPath(slug))),
            { recursive: true },
          );
          return writeFileTurn(spikeReportPath(slug), `done ${slug}`)(req, ctx);
        },
        { when: whenTurn({ step: "implement" }), fallback: true },
      );
      harness.script(
        (req, ctx) => {
          ctx.writeOutcome(
            outcome({
              ending: { ending: "integrate" },
              summary: "approved",
              verdict: "approve",
              changeSummary: "approved",
            }),
          );
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "review" }), fallback: true },
      );

      const res = await runDispatch(runtime, { iteration: 1 });
      expect(res).toMatchObject({ reason: "boundary" });
      expect(simpleInitialPrompt).toContain(upscopeId);
      expect(simpleInitialPrompt).toContain("concernDismissals");
      expect(simpleRepairPrompt).toContain(
        'unknown simple upscope concern id "wrong-id"',
      );
      expect(simpleCalls).toBe(2);
      expect(ran).toContain("simple-u");
      expect(ran).toContain("after-u");
      expect(ran.indexOf("simple-u")).toBeLessThan(ran.indexOf("after-u"));

      const tasks = await runtime.store.listTasks();
      const records = await runtime.store.listRecords();
      const state = derive(tasks, records, runtime.configs.process.flows).tasks;
      expect(state["simple-u"]!.status).toBe("finished");
      expect(state["after-u"]!.status).not.toBe("parked");

      const implementRecord = records.find(
        (record) =>
          record.slug === "simple-u" &&
          record.step === "implement" &&
          record.outcome !== undefined,
      );
      expect(implementRecord?.outcome?.concernDismissals).toEqual([
        {
          id: upscopeId,
          reason: "not valid: already handled in src/helper.ts",
        },
      ]);
      expect(implementRecord?.repairFindings).toContain(
        'unknown simple upscope concern id "wrong-id": the task cites ' +
          upscopeId,
      );
      expect(
        deriveConcerns(records, { tasks }).dispositions.get(upscopeId),
      ).toMatchObject({
        kind: "dismissed",
        reason: "not valid: already handled in src/helper.ts",
      });
    } finally {
      cleanupFlowRepo(repo);
    }
  });
});
