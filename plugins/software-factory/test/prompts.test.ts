import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  setDefaultTimeout,
} from "bun:test";
import fs from "node:fs";
import path from "node:path";
import yaml from "yaml";
import { z } from "zod";
import { validateFile } from "../src/cli/commands.js";
import { loadConfigs } from "../src/kernel/config.js";
import {
  expectationForStep,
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
import { loadPromptLibrary, loadPrompts } from "../src/kernel/prompts.js";
import { validatePlanCheck } from "../src/kernel/plan-check.js";
import { qaOutcomeSchema } from "../src/kernel/qa.js";
import { parseTaskFile, taskFrontmatterSchema } from "../src/kernel/tasks.js";
import type { ProcessConfig, RunConfig } from "../src/kernel/types.js";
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
import { makeTmp, removeTree } from "./helpers/tmp.js";
import { TEST_BOUNDARY } from "./kernel/helpers.js";
import {
  outcomeBlocks,
  writeExamplePrompts,
  writeRecordOutcome,
} from "./kernel/outcome-fixtures.js";

const TEST_TIMEOUT_MS = 120_000;
if (process.platform === "win32") setDefaultTimeout(TEST_TIMEOUT_MS);

let dir: string;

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

function registerPromptsPromptLibraryPart1(): void {
  it("renders includes and leaves no unresolved variables", () => {
    const lib = loadPromptLibrary({ builtinDir: dir });
    expect(lib.render("steps/develop", { task: "add auth" })).toContain(
      "Task: add auth",
    );
    expect(lib.render("steps/develop", { task: "add auth" })).toContain(
      "Workspace Containment",
    );
  });

  it("throws for a missing variable and reports placeholders", () => {
    const lib = loadPromptLibrary({ builtinDir: dir });
    expect(lib.placeholders("steps/develop")).toEqual(["task"]);
    expect(() => lib.render("steps/develop", {})).toThrow(
      "Missing required prompt variables",
    );
    expect(() => lib.render("steps/missing", {})).toThrow("not found");
  });

  it("resolves a computed include from a known variable and skips an empty one", () => {
    const lib = loadPromptLibrary({
      builtinDir: dir,
      overrides: {
        reviewer: '{% include "author/{{ author }}/body" %}',
        "include/author/implementer/body": "{{ body_var }}",
        architect:
          '{% if project_type != "" %}{% include "project-type/{{ project_type }}" %}{% endif %}',
      },
    });
    expect(lib.placeholders("reviewer")).toEqual(["author"]);
    expect(lib.placeholders("reviewer", { author: "implementer" })).toEqual([
      "author",
      "body_var",
    ]);
    expect(lib.placeholders("architect", { project_type: "" })).toEqual([
      "project_type",
    ]);
    expect(() =>
      lib.placeholders("architect", { project_type: "software" }),
    ).toThrow('Prompt fragment "include/project-type/software" not found');
  });

  it("lets the process config replace the calibration partial", () => {
    const process = {
      flows: {},
      boundary: TEST_BOUNDARY,
      reminders: 1,
      calibration: "CUSTOM CALIBRATION",
    } as ProcessConfig;
    const lib = loadPrompts(process, dir, { run: {} as RunConfig });
    expect(lib.render("include/rules/calibration", {})).toBe(
      "CUSTOM CALIBRATION",
    );
    // Built-ins still render when the process config sets no calibration.
    const builtin = loadPrompts(
      { flows: {}, boundary: TEST_BOUNDARY, reminders: 1 } as ProcessConfig,
      dir,
      { run: {} as RunConfig },
    );
    const builtinRender = builtin.render("include/rules/calibration", {});
    expect(builtinRender).not.toBe("CUSTOM CALIBRATION");
    expect(builtinRender.trim()).not.toBe("");
  });
}

function registerPromptsPromptLibraryPart2(): void {
  it("lets an override directory shadow the built-in fragment", () => {
    const overrideDir = makeTmp("prompts-override-");
    try {
      fs.mkdirSync(path.join(overrideDir, "steps"), { recursive: true });
      fs.writeFileSync(
        path.join(overrideDir, "steps", "develop.md"),
        "override {{task}}",
      );
      const lib = loadPromptLibrary({
        builtinDir: dir,
        overrideDirs: [overrideDir],
      });
      expect(lib.render("steps/develop", { task: "x" })).toBe("override x");
    } finally {
      removeTree(overrideDir);
    }
  });

  it("child scopes shadow the parent without mutating it", () => {
    const lib = loadPromptLibrary({
      builtinDir: dir,
      defaults: { task: "parent" },
    });
    const child = lib.child({ task: "child" });
    expect(child.render("steps/develop")).toContain("Task: child");
    expect(lib.render("steps/develop")).toContain("Task: parent");
    expect(child.render("steps/develop", { task: "render" })).toContain(
      "Task: render",
    );
    expect(child.defaults.task).toBe("parent");
  });

  it("unreferenced getters do not run and referenced getters run once", () => {
    let usedCalls = 0;
    let unusedCalls = 0;
    const layer: Record<string, unknown> = {};
    Object.defineProperty(layer, "used", {
      enumerable: true,
      configurable: true,
      get(): string {
        usedCalls += 1;
        return "U";
      },
    });
    Object.defineProperty(layer, "unused", {
      enumerable: true,
      configurable: true,
      get(): string {
        unusedCalls += 1;
        return "X";
      },
    });
    const lib = loadPromptLibrary({
      builtinDir: dir,
      overrides: { plain: "{{used}} {{used}}", other: "{{unused}}" },
    }).child(layer);
    expect(lib.render("plain")).toBe("U U");
    expect(usedCalls).toBe(1);
    expect(unusedCalls).toBe(0);
    expect(lib.render("other")).toBe("X");
    expect(unusedCalls).toBe(1);
  });

  it("an absent env key in an if renders without throwing", () => {
    const overrides = {
      envtest: "{% if env.FACTORY_PROMPT_MISSING %}YES{% else %}NO{% endif %}",
    };
    expect(
      loadPromptLibrary({ builtinDir: dir, overrides, env: {} }).render(
        "envtest",
      ),
    ).toBe("NO");
    expect(
      loadPromptLibrary({ builtinDir: dir, overrides }).render("envtest"),
    ).toBe("NO");
    expect(
      loadPromptLibrary({
        builtinDir: dir,
        overrides,
        env: { FACTORY_PROMPT_MISSING: "1" },
      }).render("envtest"),
    ).toBe("YES");
  });
}

describe("prompts: PromptLibrary", () => {
  beforeEach(() => {
    dir = makeTmp("prompts-test-");
    fs.mkdirSync(path.join(dir, "include", "_shared"), { recursive: true });
    fs.mkdirSync(path.join(dir, "steps"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "include", "_shared", "containment.md"),
      "Workspace Containment: stay inside the worktree.",
    );
    fs.writeFileSync(
      path.join(dir, "steps", "develop.md"),
      "# Develop\nTask: {{task}}\n{% include '_shared/containment' %}\n",
    );
  });

  afterEach(() => {
    removeTree(dir);
  });

  registerPromptsPromptLibraryPart1();
  registerPromptsPromptLibraryPart2();
});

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
  promptsSchemaSkeletonsPart4();
  promptsSchemaSkeletonsPart6();
});
