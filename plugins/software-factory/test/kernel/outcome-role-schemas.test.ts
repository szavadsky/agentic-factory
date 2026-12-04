import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { validateFile } from "../../src/cli/commands.js";
import { loadConfigs } from "../../src/kernel/config.js";
import {
  KERNEL_TURN_STEPS,
  parseOutcome,
  processStepOutcomeContract,
  validateExpectation,
} from "../../src/kernel/outcome.js";
import {
  OUTCOME_SCHEMAS,
  kernelStepOutcomeSchema,
  outcomeSchemaNames,
  planReturnOutcomeSchema,
} from "../../src/kernel/outcome-schemas.js";
import { packPreparerOutcomeSchema } from "../../src/kernel/pack-prep-outcome.js";
import { outcomeSchema } from "../../src/kernel/types.js";
import { makeTmp } from "../helpers/tmp.js";
import { writeFile } from "../helpers/validate.js";
import { preflightFixture, preflightRefusal } from "./preflight-helpers.js";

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

  it("allows resolveCicdConcern on architect and rejects it on review and general steps", async () => {
    const root = makeTmp("resolve-cicd-role-");
    try {
      const body =
        "status: done\nsummary: checked CI\nresolveCicdConcern: false\n";
      const archFile = writeFile(
        root,
        "arch/outcome.yaml",
        `${body}decision: continue\n`,
      );
      expect(
        (await validateFile(archFile, { step: "architect", repo: root }))
          .findings,
      ).toEqual([]);

      const revFile = writeFile(
        root,
        "rev/outcome.yaml",
        `${body}verdict: approve\nchangeSummary: ok\n`,
      );
      const revResult = await validateFile(revFile, {
        step: "review",
        repo: root,
      });
      expect(revResult.findings.join("\n")).toContain("resolveCicdConcern");
      const generalFile = writeFile(
        root,
        "steward/outcome.yaml",
        "status: done\nsummary: hosted\nresolveCicdConcern: false\n",
      );
      const generalResult = await validateFile(generalFile, {
        step: "steward",
        repo: root,
      });
      expect(generalResult.findings.join("\n")).toContain("resolveCicdConcern");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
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
});
