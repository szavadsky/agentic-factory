import { describe, expect, it } from "bun:test";
import yaml from "yaml";
import { z } from "zod";
import { validateFile } from "../src/cli/commands.js";
import { loadConfigs } from "../src/kernel/config.js";
import {
  type OutcomeExpectation,
  parseOutcome,
  processStepOutcomeContract,
} from "../src/kernel/outcome.js";
import {
  outcomeExamples,
  outcomeExampleVar,
} from "../src/kernel/outcome-example.js";
import { validateExpectation } from "../src/kernel/outcome-expectation.js";
import {
  implementOutput,
  type OutputKind,
  outputKindForName,
  qaOutput,
  reviewOutput,
} from "../src/kernel/output-kind.js";
import { packPreparerOutcomeSchema } from "../src/kernel/pack-prep-outcome.js";
import { validatePlanCheck } from "../src/kernel/plan-check.js";
import { dryRunPrompts } from "../src/kernel/prompt-dry-run.js";
import { renderSkeleton } from "../src/kernel/prompt-schema.js";
import { parseTaskFile, taskFrontmatterSchema } from "../src/kernel/tasks.js";
import {
  concernSchema,
  outcomeSchema,
  planCheckEvidenceSchema,
  planCheckFollowUpSchema,
  planCheckRouteEntrySchema,
  planCheckSchema,
  planReviewFindingSchema,
  planReviewMarkSchema,
  planReviewOutcomeSchema,
  replySchema,
  stallRouteEntrySchema,
  steerAnswerSchema,
  steerRouteEntrySchema,
} from "../src/kernel/types.js";
import { FIXTURE_PROCESS_DEFAULT } from "./helpers/fixture-process.js";
import { makeTmp } from "./helpers/tmp.js";
import {
  outcomeBlocks,
  writeExamplePrompts,
  writeRecordOutcome,
} from "./kernel/outcome-fixtures.js";

/** One top-level field's rendered shape, before its trailing comment. */
function skeletonShape(skeleton: string, key: string): string {
  const line = skeleton
    .split("\n")
    .find((candidate) => candidate.startsWith(`${key}: `));
  if (!line) throw new Error(`skeleton has no ${key} line`);
  const [shape = ""] = line.split("  # ");
  return shape;
}

type ExampleOutput = OutcomeExpectation | OutputKind;

/** A role prompt and the output kind or legacy expectation its step enforces. */
const ROLE_OUTPUTS: [string, ExampleOutput][] = [
  ["architect", "architect"],
  ["architect-brief", "architect"],
  ["subarchitect", "architect"],
  ["implementer", implementOutput],
  ["reviewer", reviewOutput],
  ["qa", qaOutput],
  ["pm", "any"],
  ["tech-lead", "any"],
  ["tech-lead-review", "any"],
  ["review-architect", "any"],
  ["architect-review-return", "any"],
  ["front", "any"],
  ["intent", "any"],
  ["digest", "any"],
  ["pack-preparer", "any"],
  ["scout", "any"],
  ["steward", "any"],
  ["tester", "any"],
  ["delivery-repair", "any"],
  ["unfinished-turn", "any"],
];

function schemaFor(output: ExampleOutput) {
  return typeof output === "string" ? outcomeSchema : output.schema;
}

function promptsOutcomeExamplesValidity() {
  it("renders two examples that parse and pass the step's expectation", () => {
    for (const [prompt, output] of ROLE_OUTPUTS) {
      const schema = schemaFor(output);
      // An empty list, so the example needs no ingested id.
      expect(
        outcomeExamples(prompt, output, schema).primary.debtClosed,
        prompt,
      ).toEqual([]);
      const blocks = outcomeBlocks(outcomeExampleVar(prompt, output, schema));
      expect(blocks, prompt).toHaveLength(1);
      for (const [index, block] of blocks.entries()) {
        const parsed = parseOutcome(block, schema);
        const findings =
          typeof output === "string"
            ? validateExpectation(parsed, output)
            : output.check(parsed);
        expect(findings, `${prompt} example ${index}`).toEqual([]);
      }
    }
  });
}

function promptsOutcomeExamplesCoverage() {
  it("renders every outcome field some step writes, so a new field cannot go missing", () => {
    const written = Object.keys(outcomeSchema.shape).filter(
      (f) => !/^(forward|upscope|resolveCicdConcern)$/.test(f),
    );
    const rendered = new Set(
      ROLE_OUTPUTS.flatMap(([p, o]) => {
        const extra =
          p === "implementer"
            ? ["cicdConcern", "changeSummary", "concernDismissals"]
            : [];
        return Object.keys(outcomeExamples(p, o, schemaFor(o), extra).primary);
      }),
    );
    expect(written.filter((field) => !rendered.has(field))).toEqual([]);
  });
}

function promptsOutcomeExamplesAlternatives() {
  it("offers the other verdict or decision as the alternative", () => {
    const review = outcomeExamples(
      "reviewer",
      reviewOutput,
      reviewOutput.schema,
    );
    expect(review.primary.verdict).toBe("approve");
    expect(review.alternative.verdict).toBe("changes");

    const architect = outcomeExamples("architect", "architect");
    expect(architect.primary.decision).toBe("continue");
    expect(architect.alternative.decision).toBe("done");

    const qa = outcomeExamples("qa", qaOutput, qaOutput.schema);
    expect(qaOutput.qaReport(qa.primary)?.verdict).toBe("accept");
    expect(qaOutput.qaReport(qa.primary)?.findings).toEqual([]);
    expect(qaOutput.qaReport(qa.alternative)?.verdict).toBe("changes");
    expect(qaOutput.qaReport(qa.alternative)?.findings.length).toBeGreaterThan(
      0,
    );
  });

  it("keeps the same outcome as the fenced-block alternative when the step gates nothing", () => {
    const any = outcomeExamples("implementer", implementOutput);
    expect(any.alternative).toEqual(any.primary);
  });
}

/** [prompt, expectation, fields its example carries, fields it must not, opt-ins] */
const NARROWING: [
  string,
  ExampleOutput,
  string[],
  string[],
  { schema?: Parameters<typeof outcomeExamples>[2]; extra?: string[] }?,
][] = [
  [
    "implementer",
    implementOutput,
    ["replies", "debtClosed", "steerAnswers"],
    ["verdict", "decision", "steerRoutes"],
  ],
  [
    "implementer",
    implementOutput,
    ["cicdConcern"],
    [],
    { extra: ["cicdConcern"] },
  ],
  [
    "reviewer",
    reviewOutput,
    ["verdict", "ending"],
    ["upscope", "decision", "planCheck"],
  ],
  [
    "architect",
    "architect",
    ["decision", "planReviewMarks", "debtClosed", "steerAnswers"],
    ["intentStatus", "verdict"],
  ],
  ["qa", qaOutput, ["qa"], ["decision", "replies"]],
  // The plan check itself belongs to the tech lead, not the PM's routing turn.
  [
    "pm",
    "any",
    [
      "steerRoutes",
      "stallRoutes",
      "planCheckRoutes",
      "debtClosed",
      "steerAnswers",
    ],
    ["planCheck", "verdict", "forward"],
  ],
  ["tech-lead", "any", ["planCheck"], []],
  ["tech-lead-review", "any", ["executionReview"], ["planCheck"]],
  ["review-architect", "any", ["planReview"], ["verdict"]],
  ["architect-review-return", "any", ["planReviewMarks"], []],
  [
    "pack-preparer",
    "any",
    ["packSections"],
    [],
    { schema: packPreparerOutcomeSchema },
  ],
];

function promptsOutcomeExamplesNarrowing() {
  it("narrows each example to the fields its step delivers", () => {
    for (const [prompt, output, has, lacks, options] of NARROWING) {
      const example = outcomeExamples(
        prompt,
        output,
        options?.schema ?? schemaFor(output),
        options?.extra,
      ).primary;
      for (const field of has) expect(example, prompt).toHaveProperty(field);
      for (const field of lacks)
        expect(example, prompt).not.toHaveProperty(field);
    }
  });
}

function promptsOutcomeExamplesNested() {
  it("renders every nested key in each field's example, so a dropped key fails", () => {
    const nested: [string, { shape: Record<string, unknown> }][] = [
      ["concerns", concernSchema],
      ["steerAnswers", steerAnswerSchema],
      ["replies", replySchema],
      ["steerRoutes", steerRouteEntrySchema],
      ["stallRoutes", stallRouteEntrySchema],
      ["planCheck", planCheckSchema],
      ["planCheck", planCheckEvidenceSchema],
      ["planCheck", planCheckFollowUpSchema],
      ["planCheckRoutes", planCheckRouteEntrySchema],
      ["planReview", planReviewOutcomeSchema],
      ["planReview", planReviewFindingSchema],
      ["planReviewMarks", planReviewMarkSchema],
    ];
    for (const [field, schema] of nested) {
      const matches = ROLE_OUTPUTS.flatMap(([p, exp]) => {
        const o = outcomeExamples(p, exp, schemaFor(exp)).primary as Record<
          string,
          unknown
        >;
        return field in o ? [[p, exp, o[field]] as const] : [];
      });
      expect(matches.length, `${field} has no example`).toBeGreaterThan(0);
      for (const [prompt, exp, value] of matches) {
        const text = yaml.stringify(value, { lineWidth: 0 });
        for (const key of Object.keys(schema.shape)) {
          if (
            key === "dismiss" &&
            field === "concerns" &&
            !(typeof exp === "object" && exp.offersDismiss)
          )
            expect(text).not.toContain(key);
          // `epics` is valid only at a depth-2 top PM, so the prompt's
          // `epics_attributable` paragraph documents it, not the shared example.
          else if (key === "epics" && field === "steerRoutes")
            expect(text).not.toContain(key);
          // `milestone` is valid only on a `new` follow-up; the example's
          // `missing-dep` entry would be refused by `validatePlanCheck` with it.
          else if (key === "milestone" && field === "planCheck")
            expect(text).not.toContain(key);
          else expect(text, `${prompt} ${field} missing ${key}`).toContain(key);
        }
      }
    }
  });
}

function promptsPlanCheckExampleNoConcerns() {
  it("the tech-lead example names no concern, so it passes a goal with no open concerns", () => {
    const outcome = outcomeSchema.parse(
      outcomeExamples("tech-lead", "any").primary,
    );
    expect(outcome.planCheck).toBeDefined();
    const plans = (outcome.planCheck?.followUps ?? []).map(
      (followUp) => `- ${followUp.slug} — bullet\n`,
    );
    expect(
      validatePlanCheck(plans, outcome, new Set()).filter((finding) =>
        finding.startsWith("concern"),
      ),
    ).toEqual([]);
  });
}

function promptsOutcomeExamplesPart2() {
  it("renders the owner's example for every fixture flow step and repair ask, and factory validate accepts it", async () => {
    const root = makeTmp("prompts-examples-");
    const configs = loadConfigs(root, {
      processDefaultPath: FIXTURE_PROCESS_DEFAULT,
    });
    // [render, prompt that owns the example, step that validates it]
    const asks: [string, string, string][] = [
      ...Object.values(configs.process.flows).flatMap((flow) =>
        flow.steps.flatMap((step): [string, string, string][] =>
          step.prompt === undefined
            ? []
            : [[step.prompt, step.prompt, step.id]],
        ),
      ),
      // A repair ask keeps the step's gated field, not the shared `any` example.
      ["architect-repair", "architect", "architect"],
      ["unfinished-turn", "implementer", "implement"],
    ];
    writeExamplePrompts(
      root,
      asks.map(([name]) => name),
    );
    const renders = new Map(
      dryRunPrompts(configs, root).map((r) => [r.name, r.text]),
    );
    for (const [name, prompt, step] of asks) {
      const text = renders.get(name);
      expect(text, `dry-run has no render for ${name}`).toBeDefined();
      const { output, expectation, schema, extraFields } =
        processStepOutcomeContract(step, configs.process);
      const exampleOutput =
        output !== undefined
          ? outputKindForName(output, schema)
          : (expectation ?? "any");
      // The dry-run renders the same generated example, not a hand copy.
      expect(text).toContain(
        outcomeExampleVar(prompt, exampleOutput, schema, extraFields),
      );
      const blocks = outcomeBlocks(text!);
      expect(blocks, `${name} examples`).toHaveLength(1);
      for (const [index, block] of blocks.entries()) {
        const file = writeRecordOutcome(root, `${name}-${index}`, step, block);
        const result = await validateFile(file, {
          step,
          repo: root,
          processDefaultPath: FIXTURE_PROCESS_DEFAULT,
        });
        expect(result.findings, `${name} example ${index}`).toEqual([]);
      }
    }
  });
}

function promptsSchemaSkeletonsPart3() {
  it("renders a nested field added to a schema, so a dropped nested key fails", () => {
    const report = (fields: z.ZodRawShape) =>
      z.object({ report: z.object(fields) });
    expect(
      skeletonShape(renderSkeleton(report({ kept: z.string() })), "report"),
    ).toBe("report: {kept}");
    expect(
      skeletonShape(
        renderSkeleton(report({ kept: z.string(), added: z.string() })),
        "report",
      ),
    ).toBe("report: {kept, added}");
  });
}

function promptsSchemaSkeletonsPart6() {
  it("keeps the frontmatter schema in step with the task parser", () => {
    const text = [
      "---",
      "slug: auth.token-refresh",
      "title: Refresh tokens",
      "type: development",
      "deps: [auth.session-store]",
      "scope: [auth]",
      "epic: auth",
      "order: 10",
      "tier: escalation",
      "revision: 1",
      "base: auth.probe",
      "replaces: [auth.old]",
      "milestone: auth-refresh",
      "concerns: [c-0123456789]",
      "source: Milestone auth / refresh",
      "envNotes:",
      "  - bun install needs the network",
      "repairTurns: 1",
      "turnMinutes: 45",
      "advisory: true",
      "fixes: [c-0123456789]",
      "simpleUpscope: true",
      "onHold: which store?",
      "deferred: the goal stands without it",
      "---",
      "",
      "Why: rotate without a re-login.",
      "Done when: refresh rotates the token.",
      "",
    ].join("\n");
    const { body: _body, ...frontmatter } = parseTaskFile(
      text,
      "auth.token-refresh",
      {
        development: {
          flow: "implement-review",
          kind: "development",
          schema: "outcome",
          group: "g",
          useWhen: "work that lands after review",
        },
      },
    );
    expect(Object.keys(frontmatter).sort()).toEqual(
      Object.keys(taskFrontmatterSchema.shape).sort(),
    );
    expect(() => taskFrontmatterSchema.parse(frontmatter)).not.toThrow();
  });
}

describe("prompts: outcome examples", () => {
  promptsOutcomeExamplesValidity();
  promptsOutcomeExamplesCoverage();
  promptsOutcomeExamplesAlternatives();
  promptsOutcomeExamplesNarrowing();
  promptsOutcomeExamplesNested();
  promptsPlanCheckExampleNoConcerns();
  promptsOutcomeExamplesPart2();
});
describe("prompts: schema skeletons", () => {
  promptsSchemaSkeletonsPart3();
  promptsSchemaSkeletonsPart6();
});

/** Prompts whose examples together carry every prose leaf in the schemas. */
const CASES: [prompt: string, output: ExampleOutput, extra: string[]][] = [
  ["implementer", implementOutput, ["changeSummary"]],
  ["reviewer", reviewOutput, ["changeSummary"]],
  ["architect", "architect", []],
  ["pm", "any", []],
  ["tech-lead", "any", []],
  ["review-architect", "any", []],
  ["qa", qaOutput, []],
  ["pack-preparer", "any", []],
];

describe("prompts: outcome example scalars", () => {
  it("renders prose fields as block scalars so a colon cannot nest them", () => {
    const text = CASES.map(([prompt, output, extra]) =>
      outcomeExampleVar(prompt, output, schemaFor(output), extra),
    ).join("\n");
    for (const field of [
      "answer",
      "changeSummary",
      "evidence",
      "finding",
      "planLine",
      "reason",
      "remarkables",
      "reply",
      "summary",
      "text",
    ]) {
      expect(text, `${field} is not a block scalar`).toMatch(
        new RegExp(`${field}:(?: \\|-|\\n\\s+- \\|-)`),
      );
    }
    // A sequence of prose renders each item as its own block scalar.
    expect(text).toMatch(/findings:\n\s+- \|-/);
    // Enums, slugs and ids stay plain: the block style is for prose only.
    for (const plain of [
      "status: done",
      "kind: debt",
      "verdict: approve",
      "ending: integrate",
      "steer: s1",
      "dep: beta",
    ]) {
      expect(text, `${plain} is not plain`).toContain(plain);
    }
    expect(text).not.toContain("calibration:");
  });
});
