import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { validateFile } from "../../src/cli/commands.js";
import { removeTreeSync } from "../../src/core/fs-retry.js";
import { fakeTurnResult } from "../../src/harness/fake/index.js";
import { changeSummaryOf } from "../../src/kernel/change-summary.js";
import { loadConfigs } from "../../src/kernel/config.js";
import { promptVars } from "../../src/kernel/flow-context.js";
import {
  flowStepOutcomeContract,
  processStepOutcomeContract,
} from "../../src/kernel/outcome.js";
import type { FlowDefinition, StepRecord } from "../../src/kernel/types.js";
import { FIXTURE_PROCESS_DEFAULT } from "../helpers/fixture-process.js";
import { makeTmp } from "../helpers/tmp.js";
import { rec, task } from "./helpers.js";
import { promptWithFolder } from "./launch-folder-helpers.js";
import { whenTurn } from "./s2-helpers.js";
import { runDispatchScenario } from "./scenario-helpers.js";
import { outcome } from "./test-env.js";

const CUSTOM_FLOW: FlowDefinition = {
  steps: [
    { id: "build", prompt: "implementer", alias: "implementer" },
    {
      id: "check-qa",
      prompt: "qa",
      alias: "qa",
      qa: true,
      changeRequests: 2,
    },
    {
      id: "audit",
      prompt: "reviewer",
      alias: "reviewer",
      review: true,
      changeRequests: 2,
    },
    {
      id: "critique",
      prompt: "adjudicator",
      alias: "reviewer",
      adjudicate: "last",
    },
  ],
  on: {
    conflict: { id: "resolve", prompt: "steward", alias: "steward" },
  },
};

function summaryRec(
  seq: number,
  step: string,
  changeSummary?: string,
  slug = "alpha",
): StepRecord {
  const patch = {
    ...(step === "resolve" ? {} : { ending: { ending: "integrate" } }),
    ...(changeSummary === undefined ? {} : { changeSummary }),
  };
  return rec(seq, {
    slug,
    step,
    outcome: outcome(patch),
  });
}

describe("changeSummaryOf", () => {
  it("prefers the latest reviewer or adjudicator summary over implementer, QA, resolve, or settler", () => {
    const records: StepRecord[] = [
      summaryRec(5, "resolve", "steward summary should be ignored"),
      summaryRec(
        4,
        "stopped-task-settler",
        "settler summary should be ignored",
      ),
      summaryRec(3, "audit", "round 1 audit summary"),
      summaryRec(1, "build", "implement summary"),
      summaryRec(2, "check-qa", "qa summary should be ignored"),
      summaryRec(6, "audit", "latest audit summary", "other-task"),
    ];
    expect(changeSummaryOf(records, "alpha", CUSTOM_FLOW)).toBe(
      "round 1 audit summary",
    );

    records.push(summaryRec(7, "critique", "  adjudicated summary  "));
    expect(changeSummaryOf(records, "alpha", CUSTOM_FLOW)).toBe(
      "adjudicated summary",
    );
  });

  it("falls back to the latest implementer summary for flows without review or when reviewer has none", () => {
    const trivial: FlowDefinition = {
      steps: [{ id: "build", prompt: "implementer", alias: "implementer" }],
      on: {
        conflict: { id: "resolve", prompt: "steward", alias: "steward" },
      },
    };
    const records = [
      summaryRec(1, "build", "first impl"),
      summaryRec(2, "build", "latest impl"),
      summaryRec(3, "resolve", "steward ignored"),
    ];
    expect(changeSummaryOf(records, "alpha", trivial)).toBe("latest impl");

    const whitespaceOnly = [
      summaryRec(1, "build", "impl fallback"),
      summaryRec(2, "audit", "   "),
    ];
    expect(changeSummaryOf(whitespaceOnly, "alpha", CUSTOM_FLOW)).toBe(
      "impl fallback",
    );
    expect(changeSummaryOf([], "alpha", CUSTOM_FLOW)).toBe("");
  });
});

describe("shared step -> changeSummary contract", () => {
  it("requires changeSummary only on development implement/review/adjudicate steps", () => {
    const root = makeTmp("change-summary-contract-");
    try {
      const configs = loadConfigs(root, {
        processDefaultPath: FIXTURE_PROCESS_DEFAULT,
      });
      const devSteps = configs.process.flows["implement-review"]!.steps;
      expect(
        flowStepOutcomeContract(
          devSteps[0],
          "development",
        ).extraFields.includes("changeSummary"),
      ).toBe(true);
      expect(
        flowStepOutcomeContract(
          devSteps[1],
          "development",
        ).extraFields.includes("changeSummary"),
      ).toBe(false);
      expect(
        flowStepOutcomeContract(
          devSteps[2],
          "development",
        ).extraFields.includes("changeSummary"),
      ).toBe(true);
      expect(
        flowStepOutcomeContract(
          devSteps[3],
          "development",
        ).extraFields.includes("changeSummary"),
      ).toBe(false);
      expect(
        flowStepOutcomeContract(devSteps[0], "spike").extraFields.includes(
          "changeSummary",
        ),
      ).toBe(false);
      expect(
        flowStepOutcomeContract(devSteps[2], "spike").extraFields.includes(
          "changeSummary",
        ),
      ).toBe(false);

      expect(
        processStepOutcomeContract("implement", configs.process).extraFields,
      ).toEqual(["changeSummary"]);
      expect(
        processStepOutcomeContract("review", configs.process).extraFields,
      ).toEqual(["changeSummary"]);
      expect(
        processStepOutcomeContract("qa", configs.process).extraFields,
      ).toEqual([]);
      expect(
        processStepOutcomeContract("resolve", configs.process).extraFields,
      ).toEqual([]);
    } finally {
      removeTreeSync(root);
    }
  });

  it("repairs missing changeSummary on development implement/review and never asks or requires it on spike", async () => {
    let implCalls = 0;
    let reviewCalls = 0;
    await runDispatchScenario({
      tasks: [
        task("alpha", { scope: ["alpha.txt"] }),
        task("probe", {
          type: "spike",
          kind: "spike",
          flow: "spike",
          scope: [".factory/spikes/probe.md"],
        }),
      ],
      script: (harness) => {
        harness.script(
          (req, ctx) => {
            implCalls += 1;
            expect(promptWithFolder(req)).toContain("changeSummary:");
            if (implCalls === 1) {
              fs.writeFileSync(
                path.join(req.cwd!, "alpha.txt"),
                "v1\n",
                "utf8",
              );
              ctx.writeOutcome(
                outcome({
                  ending: { ending: "integrate" },
                  summary: "alpha implemented",
                }),
              );
            } else {
              ctx.writeOutcome(
                outcome({
                  ending: { ending: "integrate" },
                  summary: "alpha implemented",
                  changeSummary: "add alpha.txt",
                }),
              );
            }
            return fakeTurnResult(req);
          },
          {
            when: whenTurn({ slug: "alpha", step: "implement" }),
            fallback: true,
          },
        );
        harness.script(
          (req, ctx) => {
            reviewCalls += 1;
            expect(promptWithFolder(req)).toContain("changeSummary:");
            if (reviewCalls === 1) {
              ctx.writeOutcome(
                outcome({
                  ending: { ending: "integrate" },
                  summary: "approved",
                  verdict: "approve",
                }),
              );
            } else {
              ctx.writeOutcome(
                outcome({
                  ending: { ending: "integrate" },
                  summary: "approved",
                  verdict: "approve",
                  changeSummary: "reviewed alpha.txt addition",
                }),
              );
            }
            return fakeTurnResult(req);
          },
          { when: whenTurn({ slug: "alpha", step: "review" }), fallback: true },
        );
        harness.script(
          (req, ctx) => {
            expect(promptWithFolder(req)).not.toContain("changeSummary");
            const report = path.join(req.cwd!, ".factory/spikes/probe.md");
            fs.mkdirSync(path.dirname(report), { recursive: true });
            fs.writeFileSync(report, "# Finding\n\nConfirmed.\n", "utf8");
            ctx.writeOutcome(
              outcome({
                ending: { ending: "integrate" },
                summary: "spike done",
              }),
            );
            return fakeTurnResult(req);
          },
          { when: whenTurn({ slug: "probe", step: "implement" }) },
        );
        harness.script(
          (req, ctx) => {
            expect(promptWithFolder(req)).not.toContain("changeSummary");
            ctx.writeOutcome(
              outcome({
                ending: { ending: "integrate" },
                summary: "spike approved",
                verdict: "approve",
              }),
            );
            return fakeTurnResult(req);
          },
          { when: whenTurn({ slug: "probe", step: "review" }) },
        );
      },
      assert: ({ records, state, runtime }) => {
        expect(state.tasks.alpha!.status).toBe("merged");
        expect(state.tasks.probe!.status).toBe("finished");
        expect(implCalls).toBe(2);
        expect(reviewCalls).toBe(2);

        const implRec = records.find(
          (r) => r.slug === "alpha" && r.step === "implement",
        );
        const revRec = records.find(
          (r) => r.slug === "alpha" && r.step === "review",
        );
        expect(implRec?.asks).toEqual(["outcome"]);
        expect(revRec?.asks).toEqual(["outcome"]);
        expect(implRec?.repairFindings?.join("\n")).toContain("changeSummary");
        expect(revRec?.repairFindings?.join("\n")).toContain("changeSummary");
        expect(
          changeSummaryOf(
            records,
            "alpha",
            runtime.configs.process.flows["implement-review"]!,
          ),
        ).toBe("reviewed alpha.txt addition");

        const devVars = promptVars(
          runtime,
          task("alpha"),
          "/tmp/wt",
          records,
          1,
          runtime.configs.process.flows["implement-review"]!,
          undefined,
          "implement",
        );
        expect(devVars.outcome_schema).toContain("changeSummary:");
        const spikeVars = promptVars(
          runtime,
          task("probe", { kind: "spike", flow: "spike" }),
          "/tmp/wt",
          records,
          1,
          runtime.configs.process.flows.spike!,
          undefined,
          "implement",
        );
        expect(spikeVars.outcome_schema).not.toContain("changeSummary");
      },
    });
  });

  it("allows failed/blocked/upscope without changeSummary and enforces task-aware CLI validation", async () => {
    const root = makeTmp("change-summary-validate-");
    try {
      const goalDir = path.join(root, ".factory", "artifacts", "demo");
      const recordsDir = path.join(root, ".records", "demo");
      fs.mkdirSync(path.join(goalDir, "tasks"), { recursive: true });
      fs.mkdirSync(recordsDir, { recursive: true });
      fs.writeFileSync(
        path.join(recordsDir, "goal.yaml"),
        `goalDir: ${goalDir}\n`,
      );
      fs.writeFileSync(
        path.join(goalDir, "tasks", "alpha.md"),
        "---\nslug: alpha\ntitle: alpha\nkind: development\nflow: implement-review\ndeps: []\n---\nDo it.\n",
      );
      fs.writeFileSync(
        path.join(goalDir, "tasks", "probe.md"),
        "---\nslug: probe\ntitle: probe\nkind: spike\nflow: spike\ndeps: []\n---\nCheck it.\n",
      );

      const writeRec = (
        id: string,
        slug: string,
        step: string,
        yaml: string,
      ) => {
        const dir = path.join(recordsDir, id);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(
          path.join(dir, "started.yaml"),
          `seq: 1\niteration: 1\nslug: ${slug}\nstep: ${step}\nround: 1\nactor: agent\n`,
        );
        const file = path.join(dir, "outcome.yaml");
        fs.writeFileSync(file, yaml);
        return file;
      };

      const missingImpl = writeRec(
        "00001-i1-alpha-implement-r1",
        "alpha",
        "implement",
        "ending:\n  ending: integrate\nsummary: done\n",
      );
      expect(
        (await validateFile(missingImpl, { repo: root })).findings[0],
      ).toContain("changeSummary is required");

      const upscopeImpl = writeRec(
        "00002-i1-alpha-implement-r1",
        "alpha",
        "implement",
        "ending:\n  ending: integrate\n  upscope: needs bigger plan\nsummary: needs bigger plan\n",
      );
      expect(
        (await validateFile(upscopeImpl, { repo: root })).findings[0],
      ).toContain("changeSummary is required");

      const blockedImpl = writeRec(
        "00004-i1-alpha-implement-r1",
        "alpha",
        "implement",
        "ending:\n  ending: no-commit\n  why: blocked\n  note: waiting on dep\nsummary: blocked\n",
      );
      expect(
        (await validateFile(blockedImpl, { repo: root })).findings,
      ).toEqual([]);

      const spikeImpl = writeRec(
        "00003-i1-probe-implement-r1",
        "probe",
        "implement",
        "ending:\n  ending: integrate\nsummary: probed\n",
      );
      expect((await validateFile(spikeImpl, { repo: root })).findings).toEqual(
        [],
      );
    } finally {
      removeTreeSync(root);
    }
  });
});
