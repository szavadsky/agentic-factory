import { describe, expect, it, setDefaultTimeout } from "bun:test";
import fs from "node:fs";
import yaml from "yaml";
import { z } from "zod";
import { validateFile } from "../src/cli/commands.js";
import { loadConfigs } from "../src/kernel/config.js";
import { resolveVars } from "../src/kernel/merge-conflict.js";
import {
  type OutcomeExpectation,
  parseOutcome,
  processStepOutcomeContract,
  validateExpectation,
} from "../src/kernel/outcome.js";
import {
  outcomeExamples,
  outcomeExampleVar,
} from "../src/kernel/outcome-example.js";
import { dryRunPrompts } from "../src/kernel/prompt-dry-run.js";
import {
  renderSkeleton,
  taskFrontmatterVar,
} from "../src/kernel/prompt-schema.js";
import { validatePlanCheck } from "../src/kernel/plan-check.js";
import { qaOutcomeSchema } from "../src/kernel/qa.js";
import { firstAskFragment, loadPrompts } from "../src/kernel/prompts.js";
import { parseTaskFile, taskFrontmatterSchema } from "../src/kernel/tasks.js";
import {
  type GateConfig,
  type KernelRuntime,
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

const TEST_TIMEOUT_MS = 300_000;
if (process.platform === "win32") setDefaultTimeout(TEST_TIMEOUT_MS);

/** Top-level `key:` lines of a rendered skeleton, in order. */
function skeletonKeys(skeleton: string): string[] {
  return skeleton
    .split("\n")
    .map((line) => /^([A-Za-z0-9_]+): /.exec(line)?.[1])
    .filter((key): key is string => key !== undefined);
}

/** One top-level field's rendered shape, before its trailing comment. */
function skeletonShape(skeleton: string, key: string): string {
  const line = skeleton
    .split("\n")
    .find((candidate) => candidate.startsWith(`${key}: `));
  if (!line) throw new Error(`skeleton has no ${key} line`);
  const [shape = ""] = line.split("  # ");
  return shape;
}

/** A role prompt and the expectation its step enforces. */
const ROLE_EXPECTATIONS: [string, OutcomeExpectation][] = [
  ["architect", "architect"],
  ["subarchitect", "architect"],
  ["implementer", "any"],
  ["reviewer", "review"],
  ["qa", "qa"],
  ["pm", "any"],
  ["plan-checker", "any"],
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

function schemaFor(expectation: OutcomeExpectation) {
  return expectation === "qa" ? qaOutcomeSchema : outcomeSchema;
}

function qaReport(outcome: unknown): { verdict: string; findings: string[] } {
  const report = (outcome as { qa?: { verdict: string; findings: string[] } })
    .qa;
  if (!report) throw new Error("outcome carries no qa report");
  return report;
}

function promptsOutcomeExamplesValidity() {
  it("renders two examples that parse and pass the step's expectation", () => {
    for (const [prompt, expectation] of ROLE_EXPECTATIONS) {
      const schema = schemaFor(expectation);
      const blocks = outcomeBlocks(
        outcomeExampleVar(prompt, expectation, schema),
      );
      expect(blocks, prompt).toHaveLength(1);
      for (const [index, block] of blocks.entries()) {
        const parsed = parseOutcome(block, schema);
        expect(
          validateExpectation(parsed, expectation),
          `${prompt} example ${index}`,
        ).toEqual([]);
      }
    }
  });

  it("keeps debtClosed empty, so the example needs no ingested id", () => {
    for (const [prompt, expectation] of ROLE_EXPECTATIONS) {
      const example = outcomeExamples(prompt, expectation).primary;
      expect(example, prompt).toHaveProperty("debtClosed");
      expect(example.debtClosed, prompt).toEqual([]);
    }
  });
}

function promptsOutcomeExamplesCoverage() {
  it("renders every outcome field some step writes, so a new field cannot go missing", () => {
    const written = Object.keys(outcomeSchema.shape).filter(
      (f) => !/^(forward|upscope|resolveCicdConcern)$/.test(f),
    );
    const rendered = new Set(
      ROLE_EXPECTATIONS.flatMap(([p, e]) => {
        const extra =
          p === "implementer" ? ["cicdConcern", "changeSummary"] : [];
        return Object.keys(outcomeExamples(p, e, undefined, extra).primary);
      }),
    );
    expect(written.filter((field) => !rendered.has(field))).toEqual([]);
  });
}

function promptsOutcomeExamplesAlternatives() {
  it("offers the other verdict or decision as the alternative", () => {
    const review = outcomeExamples("reviewer", "review");
    expect(review.primary.verdict).toBe("approve");
    expect(review.alternative.verdict).toBe("changes");

    const architect = outcomeExamples("architect", "architect");
    expect(architect.primary.decision).toBe("continue");
    expect(architect.alternative.decision).toBe("done");

    const qa = outcomeExamples("qa", "qa", qaOutcomeSchema);
    expect(qaReport(qa.primary).verdict).toBe("accept");
    expect(qaReport(qa.primary).findings).toEqual([]);
    expect(qaReport(qa.alternative).verdict).toBe("changes");
    expect(qaReport(qa.alternative).findings.length).toBeGreaterThan(0);
  });

  it("keeps the same outcome as the fenced-block alternative when the step gates nothing", () => {
    const any = outcomeExamples("implementer", "any");
    expect(any.alternative).toEqual(any.primary);
  });
}

function promptsOutcomeExamplesNarrowing() {
  it("narrows each example to the fields its step delivers", () => {
    const implementer = outcomeExamples("implementer", "any").primary;
    expect(implementer).toHaveProperty("replies");
    expect(implementer).not.toHaveProperty("verdict");
    expect(implementer).not.toHaveProperty("decision");

    const reviewer = outcomeExamples("reviewer", "review").primary;
    expect(reviewer).toHaveProperty("verdict");
    expect(reviewer).not.toHaveProperty("upscope");
    expect(reviewer).not.toHaveProperty("decision");
    expect(reviewer).not.toHaveProperty("planCheck");

    const architect = outcomeExamples("architect", "architect").primary;
    expect(architect).toHaveProperty("decision");
    expect(architect).not.toHaveProperty("intentStatus");
    expect(architect).not.toHaveProperty("verdict");

    const qa = outcomeExamples("qa", "qa", qaOutcomeSchema).primary;
    expect(qaReport(qa).verdict).toBe("accept");
    expect(qa).not.toHaveProperty("decision");
    expect(qa).not.toHaveProperty("replies");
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
      const matches = ROLE_EXPECTATIONS.flatMap(([p, exp]) => {
        const o = outcomeExamples(p, exp).primary as Record<string, unknown>;
        return field in o ? [[p, exp, o[field]] as const] : [];
      });
      expect(matches.length, `${field} has no example`).toBeGreaterThan(0);
      for (const [prompt, exp, value] of matches) {
        const text = yaml.stringify(value, { lineWidth: 0 });
        for (const key of Object.keys(schema.shape)) {
          if (key === "dismiss" && field === "concerns" && exp !== "review")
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
  it("the plan-checker example names no concern, so it passes a goal with no open concerns", () => {
    const outcome = outcomeSchema.parse(
      outcomeExamples("plan-checker", "any").primary,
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
  it(
    "renders both examples for every fixture flow step, and factory validate accepts them",
    async () => {
      const root = makeTmp("prompts-examples-");
      const configs = loadConfigs(root, {
        processDefaultPath: FIXTURE_PROCESS_DEFAULT,
      });
      writeExamplePrompts(
        root,
        Object.values(configs.process.flows).flatMap((f) =>
          f.steps.map((step) => step.prompt),
        ),
      );
      const renders = new Map(
        dryRunPrompts(configs, root).map((r) => [r.name, r.text]),
      );
      for (const flow of Object.values(configs.process.flows)) {
        for (const step of flow.steps) {
          if (step.prompt === undefined) continue;
          const text = renders.get(step.prompt);
          expect(
            text,
            `dry-run has no render for ${step.prompt}`,
          ).toBeDefined();
          const { expectation, schema, extraFields } =
            processStepOutcomeContract(step.id, configs.process);
          const expected = outcomeExampleVar(
            step.prompt,
            expectation,
            schema,
            extraFields,
          );
          // The dry-run renders the same generated example, not a hand copy.
          expect(text).toContain(expected);
          const blocks = outcomeBlocks(text!);
          expect(blocks, `${step.id} examples`).toHaveLength(1);
          for (const [index, block] of blocks.entries()) {
            const file = writeRecordOutcome(
              root,
              `${step.id}-${index}`,
              step.id,
              block,
            );
            const result = await validateFile(file, {
              step: step.id,
              repo: root,
              processDefaultPath: FIXTURE_PROCESS_DEFAULT,
            });
            expect(result.findings, `${step.id} example ${index}`).toEqual([]);
          }
        }
      }
    },
    TEST_TIMEOUT_MS,
  );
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

function promptsSchemaSkeletonsPart4() {
  it("renders the fields a prompt author writes", () => {
    expect(skeletonKeys(taskFrontmatterVar())).toEqual(
      "slug title type deps relatedIntentSlugs epic tier revision base milestone concerns source design envNotes repairTurns turnMinutes advisory fixes".split(
        " ",
      ),
    );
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
      "tier: escalation",
      "revision: 1",
      "base: auth.probe",
      "milestone: auth-refresh",
      "concerns: [c-0123456789]",
      "source: Milestone auth / refresh",
      "envNotes:",
      "  - bun install needs the network",
      "repairTurns: 1",
      "turnMinutes: 45",
      "advisory: true",
      "fixes: [c-0123456789]",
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
describe("prompts: task-local resolve", () => {
  it("stays task-local with fast gates only while the goal steward keeps its role", () => {
    const root = makeTmp("factory-resolve-prompt-");
    try {
      const configs = loadConfigs(root);
      const resolveStep = configs.process.flows["implement-review"]!.steps.find(
        (step) => step.id === "resolve",
      );
      expect(resolveStep?.prompt).toBe("resolve");
      expect(configs.process.boundary.steward.prompt).toBe("steward");
      const gates: GateConfig[] = [
        { id: "unit", command: "bun test" },
        {
          id: "e2e",
          command: "bun run e2e",
          tier: "slow",
          describe: "full suite",
        },
      ];
      const runtime = {
        paths: { repoRoot: root },
        store: { goalDir: root },
        configs: { repo: { gates } },
      } as unknown as KernelRuntime;
      const prompts = loadPrompts(configs.process, root);
      const taskVars = resolveVars(
        runtime,
        "/wt/demo/task",
        "factory-task/demo/task",
        "abcdef1234567890",
        ["conflict.txt"],
        [],
        undefined,
        undefined,
        { fastGatesOnly: true },
      );
      const renderVars = {
        ...taskVars,
        outcome_path: "/wt/demo/task/outcome.yaml",
      };
      const initial = prompts.render("resolve", renderVars);
      const resumedIdentity = firstAskFragment(prompts, "resolve", true);
      expect(resumedIdentity).toBe("top/resumed/resolve");
      const resumed = prompts.render(resumedIdentity, renderVars);
      for (const text of [initial, resumed]) {
        expect(text).toContain("task-local");
        expect(text).not.toContain("cross-task");
        expect(text).not.toContain("one owner");
        expect(text).not.toContain("bun run e2e");
        expect(text).not.toContain("full suite");
        expect(text).not.toContain("Run the gate commands");
        expect(text).toContain("bun test");
        expect(text).toMatch(/do not run the full gate list or slow suites/i);
      }
      const stewardVars = resolveVars(
        runtime,
        "/wt/demo/task",
        "factory-task/demo/task",
        "abcdef1234567890",
        ["conflict.txt"],
        [],
      );
      const steward = prompts.render("steward", {
        ...stewardVars,
        outcome_path: "/wt/demo/task/outcome.yaml",
      });
      expect(steward).toContain("cross-task merge state");
      expect(steward).toContain("bun run e2e");
      expect(steward).toContain("Run the gate commands");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("prompts: schema skeletons", () => {
  promptsSchemaSkeletonsPart3();
  promptsSchemaSkeletonsPart4();
  promptsSchemaSkeletonsPart6();
});
