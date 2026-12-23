import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { validateFile } from "../../src/cli/commands.js";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { loadConfigs } from "../../src/kernel/config.js";
import { contextPackRelPath } from "../../src/kernel/context-pack.js";
import {
  KERNEL_TURN_STEPS,
  parseOutcome,
  processStepOutcomeContract,
} from "../../src/kernel/outcome.js";
import { validateExpectation } from "../../src/kernel/outcome-expectation.js";
import {
  kernelStepOutcomeSchema,
  OUTCOME_SCHEMAS,
  outcomeSchemaNames,
  planReturnOutcomeSchema,
} from "../../src/kernel/outcome-schemas.js";
import { PACK_PREP_STEP, runPackPreparer } from "../../src/kernel/pack-prep.js";
import { packPreparerOutcomeSchema } from "../../src/kernel/pack-prep-outcome.js";
import { goalPlan } from "../../src/kernel/plan-file.js";
import {
  PLAN_RETURN_STEP,
  runArchitectReturn,
} from "../../src/kernel/plan-review.js";
import { outcomeSchema } from "../../src/kernel/types.js";
import { makeTmp } from "../helpers/tmp.js";
import { writeFile } from "../helpers/validate.js";
import { causeText } from "./helpers.js";
import { FINDINGS } from "./plan-review-fixtures.js";
import { preflightFixture, preflightRefusal } from "./preflight-helpers.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  setupFlowRepo,
  whenTurn,
} from "./s2-helpers.js";
import { outcome } from "./test-env.js";

const STRICT_ROLE_NAMES = [
  "implement",
  "review",
  "adjudication",
  "qa",
  "architect",
  "pm",
  "plan-checker",
  "plan-review",
] as const;

describe("per-role outcome schemas", () => {
  it("maps every outcomeSchema field to at least one strict role and rejects cross-role fields", () => {
    const covered = new Set<string>();
    for (const name of STRICT_ROLE_NAMES) {
      const shape = (
        OUTCOME_SCHEMAS[name] as { shape: Record<string, unknown> }
      ).shape;
      for (const key of Object.keys(shape)) covered.add(key);
    }
    for (const key of Object.keys(outcomeSchema.shape)) {
      expect(covered.has(key), `unmapped outcome field: ${key}`).toBe(true);
    }

    expect(() =>
      parseOutcome(
        "status: done\nsummary: ok\nverdict: approve\n",
        OUTCOME_SCHEMAS.implement,
      ),
    ).toThrow(/verdict/);
    expect(() =>
      parseOutcome(
        "status: done\nsummary: ok\nverdict: approve\nreplies:\n  - finding: 1\n    reply: fixed\n",
        OUTCOME_SCHEMAS.review,
      ),
    ).toThrow(/replies/);
    expect(() =>
      parseOutcome(
        "status: done\nsummary: ok\nverdict: approve\ndecision: continue\n",
        OUTCOME_SCHEMAS.adjudication,
      ),
    ).toThrow(/decision/);
    expect(() =>
      parseOutcome(
        "status: done\nsummary: ok\nqa:\n  verdict: accept\n  findings: []\nverdict: approve\n",
        OUTCOME_SCHEMAS.qa,
      ),
    ).toThrow(/verdict/);
    expect(() =>
      parseOutcome(
        "status: done\nsummary: ok\ndecision: continue\nverdict: approve\n",
        OUTCOME_SCHEMAS.architect,
      ),
    ).toThrow(/verdict/);
    expect(() =>
      parseOutcome(
        "status: done\nsummary: ok\nplanCheck:\n  verdict: progress\n",
        OUTCOME_SCHEMAS.pm,
      ),
    ).toThrow(/planCheck/);
    expect(() =>
      parseOutcome(
        "status: done\nsummary: ok\nsteerRoutes: []\n",
        OUTCOME_SCHEMAS["plan-checker"],
      ),
    ).toThrow(/steerRoutes/);
    expect(() =>
      parseOutcome(
        "status: done\nsummary: ok\nplanCheck:\n  verdict: progress\n",
        OUTCOME_SCHEMAS["plan-review"],
      ),
    ).toThrow(/planCheck/);
  });

  it("still requires changeSummary on completed implement, review, and adjudicate steps", async () => {
    const root = makeTmp("role-change-summary-");
    try {
      writeFile(
        root,
        ".factory/process.yaml",
        [
          "flows:",
          "  implement-review:",
          "    steps:",
          "      - id: implement",
          "        prompt: implementer",
          "        alias: implementer",
          "        schema: implement",
          "      - id: review",
          "        prompt: reviewer",
          "        alias: reviewer",
          "        review: true",
          "      - id: adjudicate",
          "        prompt: adjudicator",
          "        alias: reviewer",
          "        adjudicate: last",
        ].join("\n"),
      );
      for (const [step, body] of [
        ["implement", "status: done\nsummary: done\n"],
        ["review", "status: done\nsummary: ok\nverdict: approve\n"],
        ["adjudicate", "status: done\nsummary: ok\nverdict: approve\n"],
      ] as const) {
        const missing = writeFile(root, `rec-${step}/outcome.yaml`, body);
        const failed = await validateFile(missing, { step, repo: root });
        expect(failed.findings.join("\n"), step).toContain("changeSummary");

        const complete = writeFile(
          root,
          `rec-${step}-ok/outcome.yaml`,
          `${body}changeSummary: summarize ${step}\n`,
        );
        const passed = await validateFile(complete, { step, repo: root });
        expect(passed.findings, step).toEqual([]);
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("accepts gateAdjudications on review and adjudication steps and rejects them on implement and architect steps", () => {
    const adjudications = [
      "gateAdjudications:",
      "  - gate: tests",
      "    test: suite/a.test.ts",
      "    disposition: flaky",
      "    evidence: passed on retry",
    ].join("\n");

    const review = parseOutcome(
      `status: done\nsummary: ok\nverdict: approve\nchangeSummary: ok\n${adjudications}\n`,
      OUTCOME_SCHEMAS.review,
    );
    expect(review.gateAdjudications).toEqual([
      {
        gate: "tests",
        test: "suite/a.test.ts",
        disposition: "flaky",
        evidence: "passed on retry",
      },
    ]);
    const adjudication = parseOutcome(
      `status: done\nsummary: ok\nverdict: approve\nchangeSummary: ok\n${adjudications}\n`,
      OUTCOME_SCHEMAS.adjudication,
    );
    expect(adjudication.gateAdjudications?.[0]?.disposition).toBe("flaky");
    expect(() =>
      parseOutcome(
        `status: done\nsummary: ok\nchangeSummary: ok\n${adjudications}\n`,
        OUTCOME_SCHEMAS.implement,
      ),
    ).toThrow(/gateAdjudications/);

    expect(() =>
      parseOutcome(
        `status: done\nsummary: ok\ndecision: continue\n${adjudications}\n`,
        OUTCOME_SCHEMAS.architect,
      ),
    ).toThrow(/gateAdjudications/);
  });

  it("validates one current-shape fixture per any kernel step and unflagged configured step", async () => {
    const root = makeTmp("any-kernel-steps-");
    try {
      writeFile(
        root,
        ".factory/process.yaml",
        [
          "flows:",
          "  custom:",
          "    steps:",
          "      - id: note",
          "        prompt: steward",
          "        alias: steward",
        ].join("\n"),
      );
      const configs = loadConfigs(root);
      const anyKernelFixtures: [string, string][] = [
        ["steward", "status: done\nsummary: resolved merge\n"],
        ["resolve", "status: done\nsummary: resolved merge\n"],
        ["decide", "status: done\nsummary: ship\nverdict: approve\n"],
        ["front", "status: done\nsummary: classified task\n"],
        [
          "tester",
          "status: done\nsummary: slow gates green\nconcerns:\n  - kind: risk\n    calibration: architect\n    text: slow test takes 12m\n",
        ],
        ["digest", "status: done\nsummary: wrote digest\n"],
        [
          "packprep",
          "status: done\nsummary: prepared pack\npackFullSections: [tasks]\n",
        ],
        [
          "planreturn",
          "status: done\nsummary: marked findings\nplanReviewMarks:\n  - finding: 1\n    mark: helpful\n",
        ],
        ["intent", "status: done\nsummary: updated intent\n"],
        ["subarchitecthost", "status: done\nsummary: hosted subarchitects\n"],
        ["note", "status: done\nsummary: custom unflagged step\nextra: kept\n"],
      ];
      for (const [step, yamlText] of anyKernelFixtures) {
        const contract = processStepOutcomeContract(step, configs.process);
        const expected =
          step === "packprep"
            ? packPreparerOutcomeSchema
            : step === "planreturn"
              ? planReturnOutcomeSchema
              : OUTCOME_SCHEMAS.general;
        expect(contract.schema, step).toBe(expected);
        const parsed = parseOutcome(yamlText, contract.schema);
        expect(validateExpectation(parsed, contract.expectation), step).toEqual(
          [],
        );
        const file = writeFile(root, `out-${step}/outcome.yaml`, yamlText);
        const validated = await validateFile(file, { step, repo: root });
        expect(validated.findings, step).toEqual([]);
      }
      expect(
        Object.keys(KERNEL_TURN_STEPS).filter(
          (k) =>
            KERNEL_TURN_STEPS[k as keyof typeof KERNEL_TURN_STEPS] === "any" &&
            k !== "pm" &&
            k !== "plancheck" &&
            k !== "planreview",
        ).length,
      ).toBe(8);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("resolves a schema in factory validate for every shipped flow step and checks step.schema in preflight", async () => {
    const root = makeTmp("all-flow-steps-validate-");
    try {
      const configs = loadConfigs(root);
      const sampleBySchema = new Map<unknown, string>([
        [
          OUTCOME_SCHEMAS.implement,
          "status: done\nsummary: impl\nchangeSummary: add change\n",
        ],
        [
          OUTCOME_SCHEMAS.qa,
          "status: done\nsummary: qa\nqa:\n  verdict: accept\n  findings: []\n",
        ],
        [
          OUTCOME_SCHEMAS.review,
          "status: done\nsummary: rev\nverdict: approve\nchangeSummary: ok\n",
        ],
        [
          OUTCOME_SCHEMAS.adjudication,
          "status: done\nsummary: adj\nverdict: approve\nchangeSummary: ok\n",
        ],
        [OUTCOME_SCHEMAS.general, "status: done\nsummary: resolved\n"],
      ]);

      for (const [flowName, flow] of Object.entries(configs.process.flows)) {
        for (const step of flow.steps) {
          const contract = processStepOutcomeContract(step.id, configs.process);
          const body = sampleBySchema.get(contract.schema);
          expect(body, `${flowName}.${step.id}`).toBeDefined();
          const file = writeFile(
            root,
            `${flowName}-${step.id}/outcome.yaml`,
            body!,
          );
          const res = await validateFile(file, { step: step.id, repo: root });
          expect(res.findings, `${flowName}.${step.id}`).toEqual([]);
        }
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }

    const f = await preflightFixture(
      [
        "aliases:",
        "  architect: { harness: fake, model: arch }",
        "  pm: { harness: fake, model: pm }",
        "  digest: { harness: fake, model: digest }",
        "  implementer: { harness: fake, model: impl }",
        "  implementer-b: { harness: fake, model: impl-b }",
        "  researcher: { harness: fake, model: research }",
        "  reviewer: { harness: fake, model: rev }",
        "  qa: { harness: fake, model: qa }",
        "  steward: { harness: fake, model: steward }",
        "  plan-checker: { harness: fake, model: check }",
        "  intent: { harness: fake, model: intent }",
        "  plan-reviewer: { harness: fake, model: plan-review }",
        "  pack-preparer: { harness: fake, model: pack-prep }",
      ].join("\n"),
      undefined,
      [
        "flows:",
        "  custom:",
        "    steps:",
        "      - id: work",
        "        prompt: implementer",
        "        alias: implementer",
        "        schema: nonexistent",
      ].join("\n"),
    );
    try {
      const err = await preflightRefusal(f.input);
      expect(err.findings).toContainEqual(
        expect.objectContaining({
          file: path.join(f.repo.dir, ".factory/process.yaml"),
          key: "flows.custom.steps.work.schema",
          message: `schema "nonexistent" is not a kernel outcome schema (${outcomeSchemaNames()})`,
        }),
      );
    } finally {
      f.repo.cleanup();
    }
  });
});

describe("kernel step role schemas", () => {
  it("rejects a packprep verdict and a planreturn decision in validate and live delivery", async () => {
    const root = makeTmp("kernel-role-reject-");
    try {
      const configs = loadConfigs(root);
      for (const step of ["packprep", "planreturn"] as const) {
        const contract = processStepOutcomeContract(step, configs.process);
        expect(contract.schema, step).toBe(kernelStepOutcomeSchema(step));
      }
      expect(kernelStepOutcomeSchema("packprep")).toBe(
        packPreparerOutcomeSchema,
      );
      expect(kernelStepOutcomeSchema("planreturn")).toBe(
        planReturnOutcomeSchema,
      );

      const packprepBad = "status: done\nsummary: prepared\nverdict: approve\n";
      expect(() =>
        parseOutcome(packprepBad, kernelStepOutcomeSchema("packprep")),
      ).toThrow(/verdict/);
      const packprepFile = writeFile(
        root,
        "bad-packprep/outcome.yaml",
        packprepBad,
      );
      expect(
        (
          await validateFile(packprepFile, { step: "packprep", repo: root })
        ).findings.join("\n"),
      ).toContain("verdict");

      const planreturnBad =
        "status: done\nsummary: marked\ndecision: continue\nplanReviewMarks:\n  - finding: 1\n    mark: helpful\n";
      expect(() =>
        parseOutcome(planreturnBad, kernelStepOutcomeSchema("planreturn")),
      ).toThrow(/decision/);
      const planreturnFile = writeFile(
        root,
        "bad-planreturn/outcome.yaml",
        planreturnBad,
      );
      expect(
        (
          await validateFile(planreturnFile, {
            step: "planreturn",
            repo: root,
          })
        ).findings.join("\n"),
      ).toContain("decision");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("refuses a live planreturn outcome carrying a cross-role field", async () => {
    const { repo, goal } = setupFlowRepo();
    const harness = new FakeHarness({ id: "fake" });
    const runtime = await makeRuntime(repo, goal, { fake: harness });
    try {
      fs.writeFileSync(
        path.join(runtime.store.goalDir, "plan.md"),
        "# Plan\n\n- alpha\n",
        "utf8",
      );
      const packRel = contextPackRelPath(1);
      const packPath = path.join(runtime.store.goalDir, packRel);
      fs.mkdirSync(path.dirname(packPath), { recursive: true });
      fs.writeFileSync(packPath, "# Pack\n", "utf8");
      // Valid marks, but a review-only field the strict return schema refuses.
      // `validate` only polices decision and verdict, so only the live
      // outcomeSchema can reject this delivery.
      harness.script(
        (req, ctx) => {
          ctx.writeOutcome(
            outcome({
              summary: "marked every finding",
              planReviewMarks: [
                { finding: 1, mark: "helpful" },
                { finding: 2, mark: "helpful" },
              ],
              findings: ["the plan repeats itself"],
            }),
          );
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: PLAN_RETURN_STEP }), fallback: true },
      );
      await runArchitectReturn(runtime, {
        iteration: 1,
        packRel,
        plan: goalPlan(runtime.store.goalDir),
        findings: FINDINGS,
        reviewers: ["plan-reviewer"],
      });
      expect(harness.calls.length).toBeGreaterThan(1);
      const records = await runtime.store.listRecords();
      expect(
        records.find((record) => record.step === PLAN_RETURN_STEP)?.outcome
          ?.status,
      ).toBe("failed");
      const missing = records.find(
        (record) => record.step === "plan-return-missing",
      );
      expect(missing?.ok).toBe(false);
      expect(causeText(missing?.cause)).toContain("findings");
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("refuses a live packprep outcome carrying a cross-role field", async () => {
    const { repo, goal } = setupFlowRepo();
    const harness = new FakeHarness({ id: "fake" });
    const runtime = await makeRuntime(repo, goal, { fake: harness });
    try {
      // `findings` is a review field: the tolerant general schema accepts it,
      // only the strict packprep outcomeSchema refuses it live. Each refused
      // delivery consumes one explicit script, so the repair asks and the
      // fallback aliases get the same stray field instead of the default.
      for (let attempt = 0; attempt < 8; attempt++) {
        harness.script(
          (req, ctx) => {
            ctx.writeOutcome(
              outcome({
                summary: "prepared",
                findings: ["stray review field"],
              }),
            );
            return fakeTurnResult(req);
          },
          { when: whenTurn({ step: PACK_PREP_STEP }) },
        );
      }
      const report = await runPackPreparer(runtime, {
        iteration: 1,
        dataRel: "context-data.json",
      });
      expect(harness.calls.length).toBeGreaterThan(0);
      expect("failure" in report).toBe(true);
    } finally {
      cleanupFlowRepo(repo);
    }
  });
});
