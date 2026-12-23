import { describe, expect, it, setDefaultTimeout } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadConfigs } from "../src/kernel/config.js";
import {
  FRONT_TRIVIAL_FLOW,
  frontClassTypesVar,
} from "../src/kernel/front-type.js";
import { outcomeExampleVar } from "../src/kernel/outcome-example.js";
import { packPreparerOutcomeSchema } from "../src/kernel/pack-prep-outcome.js";
import { MILESTONE_FIELDS } from "../src/kernel/plan-file.js";
import { dryRunPrompts } from "../src/kernel/prompt-dry-run.js";
import {
  milestoneFieldsVar,
  taskTypesVar,
  tierNamesVar,
} from "../src/kernel/prompt-schema.js";
import { loadPrompts } from "../src/kernel/prompts.js";
import type { ProcessConfig } from "../src/kernel/types.js";
import { FIXTURE_PROCESS_DEFAULT } from "./helpers/fixture-process.js";
import { makeTmp, removeTree } from "./helpers/tmp.js";
import { TEST_BOUNDARY } from "./kernel/helpers.js";

const TEST_TIMEOUT_MS = 300_000;
if (process.platform === "win32") setDefaultTimeout(TEST_TIMEOUT_MS);

describe("prompts: config names", () => {
  it("renders one block per group in group order, each type under its own group", () => {
    const rendered = taskTypesVar(
      {
        spike: {
          flow: "spike",
          kind: "spike",
          schema: "outcome",
          group: "knowledge",
          useWhen: "a question only evidence answers",
        },
        development: {
          flow: "implement-review",
          kind: "development",
          schema: "outcome",
          group: "delivery",
          useWhen: "work that lands after review",
        },
        trivial: {
          flow: "just-implement",
          kind: "development",
          schema: "outcome",
          group: "delivery",
          useWhen: "a small fully understood change",
        },
      },
      {
        delivery: { useWhen: "the work merges" },
        knowledge: { useWhen: "a decision needs a finding" },
      },
    );
    for (const value of [
      "the work merges",
      "a decision needs a finding",
      "work that lands after review",
      "a small fully understood change",
      "a question only evidence answers",
    ]) {
      expect(rendered).toContain(value);
    }
    const order = [
      "delivery",
      "development",
      "trivial",
      "knowledge",
      "spike",
    ].map((value) => rendered.indexOf(value));
    expect(order.every((at) => at >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  it("refuses a type whose group is not declared", () => {
    expect(() =>
      taskTypesVar(
        {
          spike: {
            flow: "spike",
            kind: "spike",
            schema: "outcome",
            group: "ghost",
            useWhen: "a question only evidence answers",
          },
        },
        { knowledge: { useWhen: "a decision needs a finding" } },
      ),
    ).toThrow('task type "spike" names group "ghost"');
  });

  it("renders an empty task type list as none", () => {
    expect(taskTypesVar({}, {})).toBe("none");
    expect(taskTypesVar(undefined, undefined)).toBe("none");
  });

  it("lists run-config aliases in config order", () => {
    expect(tierNamesVar({ implementer: {}, escalation: {} })).toBe(
      "implementer, escalation",
    );
    expect(tierNamesVar({})).toBe("none");
    expect(tierNamesVar(undefined)).toBe("none");
  });

  registerTypeFlags();

  registerFrontClassTypes();
});

const GROUPS = { g: { useWhen: "any" } };

/** A type's marker flags are part of the catalog planners read. */
function registerTypeFlags(): void {
  it("marks a nogit type in the rendered catalog", () => {
    const flagged = taskTypesVar(
      {
        "fact-finder": {
          flow: "fact-find",
          kind: "spike",
          schema: "outcome",
          group: "g",
          nogit: true,
          useWhen: "research a library",
        },
      },
      GROUPS,
    );
    const plain = taskTypesVar(
      {
        "fact-finder": {
          flow: "fact-find",
          kind: "spike",
          schema: "outcome",
          group: "g",
          useWhen: "research a library",
        },
      },
      GROUPS,
    );
    expect(flagged).toContain("fact-finder");
    expect(flagged).toContain("research a library");
    expect(flagged).toContain("nogit");
    expect(plain).not.toContain("nogit");
  });

  it("marks a promote type in the rendered catalog", () => {
    const flagged = taskTypesVar(
      {
        release: {
          flow: "spike",
          kind: "spike",
          schema: "outcome",
          group: "g",
          nogit: true,
          promote: true,
          useWhen: "a build must go out",
        },
      },
      GROUPS,
    );
    const plain = taskTypesVar(
      {
        release: {
          flow: "spike",
          kind: "spike",
          schema: "outcome",
          group: "g",
          nogit: true,
          useWhen: "a build must go out",
        },
      },
      GROUPS,
    );
    expect(flagged).toContain("release");
    expect(flagged).toContain("promote");
    expect(plain).not.toContain("promote");
  });
}

function registerFrontClassTypes(): void {
  it("renders every configured development type a front class may write", () => {
    const rendered = frontClassTypesVar({
      feature: {
        flow: "feature",
        kind: "development",
        schema: "outcome",
        group: "g",
        useWhen: "a repo's own delivery shape",
      },
      development: {
        flow: "implement-review",
        kind: "development",
        schema: "outcome",
        group: "g",
        useWhen: "work that lands after review",
      },
      trivial: {
        flow: FRONT_TRIVIAL_FLOW,
        kind: "development",
        schema: "outcome",
        group: "g",
        useWhen: "a small fully understood change",
      },
      spike: {
        flow: "spike",
        kind: "spike",
        schema: "outcome",
        group: "g",
        useWhen: "a question only evidence answers",
      },
    });
    for (const value of ["trivial", "feature", "development"]) {
      expect(rendered).toContain(value);
    }
    expect(rendered).not.toContain("spike");
    const order = ["trivial", "feature", "development"].map((value) =>
      rendered.indexOf(value),
    );
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    const empty = frontClassTypesVar({});
    expect(empty).toContain("none");
    expect(empty).not.toContain("feature");
  });

  it("has no task type for a class whose only development flow is the trivial one", () => {
    const rendered = frontClassTypesVar({
      trivial: {
        flow: FRONT_TRIVIAL_FLOW,
        kind: "development",
        schema: "outcome",
        group: "g",
        useWhen: "a small fully understood change",
      },
    });
    expect(rendered).toContain("trivial");
    expect(rendered).toContain("none");
    expect(rendered).not.toContain("feature");
    expect(rendered).not.toContain("development");
  });
}

describe("prompts: configured use-when", () => {
  it(
    "renders a repo's own use-when to the architect, PM and checker",
    () => {
      const root = makeTmp("prompts-use-when-");
      fs.mkdirSync(path.join(root, ".factory"), { recursive: true });
      fs.writeFileSync(
        path.join(root, ".factory/process.yaml"),
        "taskTypes:\n  development:\n    flow: implement-review\n    kind: development\n    schema: outcome\n    group: delivery\n    useWhen: touches the billing ledger\n",
      );
      try {
        const renders = new Map(
          dryRunPrompts(loadConfigs(root), root).map((render) => [
            render.name,
            render.text,
          ]),
        );
        for (const name of ["architect", "pm", "plan-checker"]) {
          expect(
            renders.get(name),
            `dry-run has no render for ${name}`,
          ).toContain("touches the billing ledger");
        }
      } finally {
        removeTree(root);
      }
    },
    TEST_TIMEOUT_MS,
  );
});

describe("prompts: schema defaults", () => {
  const scope1 = promptsSchemaDefaultsPart1();
  promptsSchemaDefaultsPart2(scope1);
});

function promptsSchemaDefaultsPart1() {
  const TASK_TYPES = {
    development: {
      flow: "implement-review",
      kind: "development" as const,
      schema: "outcome",
      group: "g",
      useWhen: "work that lands after review",
    },
    spike: {
      flow: "spike",
      kind: "spike" as const,
      schema: "outcome",
      group: "g",
      useWhen: "a question only evidence answers",
    },
  };

  function libraryWithConfig(
    taskTypes: Record<string, unknown> = TASK_TYPES,
    aliases?: Record<string, unknown>,
  ) {
    return loadPrompts(
      {
        flows: {},
        taskTypes,
        taskTypeGroups: { g: { useWhen: "any work" } },
        boundary: TEST_BOUNDARY,
        reminders: 1,
      } as unknown as ProcessConfig,
      os.tmpdir(),
      { aliases },
    );
  }

  it("fills the outcome partial from the schema with the outcome path", () => {
    const library = libraryWithConfig({});
    const example = path.join(os.tmpdir(), "outcome_schema.md");
    const rendered = library.render("include/outcome/outcome", {
      outcome_path: path.join(os.tmpdir(), "outcome.yaml"),
      outcome_example_path: example,
    });
    expect(rendered).toContain(`Example: \`${example}\``);
    expect(rendered).not.toContain("{{");
    const body = library.defaults.outcome_schema;
    expect(body).toContain("status: done");
    expect(body).toContain("replies:");
    expect(body).not.toContain("status: done |");
  });

  return { TASK_TYPES, libraryWithConfig };
}

function promptsSchemaDefaultsPart2(
  scope: ReturnType<typeof promptsSchemaDefaultsPart1>,
) {
  const { libraryWithConfig, TASK_TYPES } = scope;
  it("fills the task-frontmatter partial from schema and config", () => {
    const rendered = libraryWithConfig(TASK_TYPES, {
      escalation: {},
    }).render("include/rules/task-frontmatter", {});
    for (const value of [
      "work that lands after review",
      "a question only evidence answers",
      "escalation",
    ]) {
      expect(rendered).toContain(value);
    }
    expect(rendered).not.toContain("{{");
  });

  it("requires the new variables on the authoring roles", () => {
    const lib = libraryWithConfig();
    expect(lib.placeholders("front")).toEqual(
      expect.arrayContaining([
        "outcome_example_path",
        "task_frontmatter",
        "task_types",
        "tiers",
      ]),
    );
    expect(lib.placeholders("front")).not.toContain("class_types");
    expect(lib.placeholders("front-type")).toEqual(
      expect.arrayContaining([
        "class_types",
        "task_frontmatter",
        "task_types",
        "tiers",
        "outcome_example_path",
      ]),
    );
    expect(lib.placeholders("pm")).toEqual(
      expect.arrayContaining([
        "outcome_example_path",
        "task_frontmatter",
        "task_types",
        "tiers",
        "milestone_fields",
      ]),
    );
    expect(lib.placeholders("pm")).not.toContain("class_types");
    expect(lib.placeholders("architect")).toEqual(
      expect.arrayContaining([
        "outcome_example_path",
        "task_types",
        "tiers",
        "milestone_fields",
      ]),
    );
    expect(milestoneFieldsVar().split(", ")).toEqual(
      MILESTONE_FIELDS.map((field) => `\`${field}:\``),
    );
  });
}

describe("prompts: repair examples", () => {
  it("keeps the reporting fields a role's turns deliver", () => {
    const pm = outcomeExampleVar("pm", "any");
    for (const field of ["steerRoutes:", "stallRoutes:", "planCheckRoutes:"]) {
      expect(pm).toContain(field);
    }
    // The plan check itself belongs to the checker, not the PM's routing turn.
    expect(pm).not.toContain("planCheck:");
    expect(pm).not.toContain("verdict:");
    expect(outcomeExampleVar("plan-checker", "any")).toContain("planCheck:");
    expect(outcomeExampleVar("reviewer", "review")).not.toContain("upscope");
    expect(
      outcomeExampleVar("reviewer", "review", undefined, ["upscope"]),
    ).toContain("upscope: no");
    expect(outcomeExampleVar("implementer", "any")).toContain("replies:");
    expect(
      outcomeExampleVar("implementer", "any", undefined, ["cicdConcern"]),
    ).toContain("cicdConcern:");
    expect(outcomeExampleVar("implementer", "any")).not.toContain(
      "steerRoutes:",
    );
    expect(
      outcomeExampleVar("pack-preparer", "any", packPreparerOutcomeSchema),
    ).toContain("packFullSections:");
    expect(outcomeExampleVar("architect", "architect")).toContain(
      "planReviewMarks:",
    );
    expect(outcomeExampleVar("review-architect", "any")).toContain(
      "planReview:",
    );
    expect(outcomeExampleVar("review-architect", "any")).not.toContain(
      "verdict:",
    );
    expect(outcomeExampleVar("architect-review-return", "any")).toContain(
      "planReviewMarks:",
    );
    // Debt closure and steer answers are protocol fields on every role's ask.
    for (const role of ["architect", "pm", "implementer"]) {
      const rendered = outcomeExampleVar(role, "any");
      expect(rendered).toContain("debtClosed:");
      expect(rendered).toContain("steerAnswers:");
    }
    expect(outcomeExampleVar("pm", "any")).not.toContain("forward:");
  });
});

describe("prompts: task type groups", () => {
  it(
    "renders one block per group, in config order, in the architect, PM and plan-checker prompts",
    () => {
      const root = makeTmp("prompts-groups-");
      try {
        const configs = loadConfigs(root, {
          processDefaultPath: FIXTURE_PROCESS_DEFAULT,
        });
        const block = taskTypesVar(
          configs.process.taskTypes,
          configs.process.taskTypeGroups,
        );
        const groups = Object.keys(configs.process.taskTypeGroups ?? {});
        expect(groups).toEqual(["delivery", "knowledge", "barrier"]);
        const renders = new Map(
          dryRunPrompts(configs, root).map((r) => [r.name, r.text]),
        );
        for (const name of ["architect", "pm", "plan-checker"]) {
          const text = renders.get(name);
          expect(text, `no dry-run render for ${name}`).toBeDefined();
          expect(text).toContain(block);
          const heads = groups.map((group) => block.indexOf(group));
          expect(
            heads.every((at) => at >= 0),
            `${name} group lines`,
          ).toBe(true);
          expect(
            [...heads].sort((a, b) => a - b),
            `${name} order`,
          ).toEqual(heads);
        }
        const delivery = block.split("\n\n")[0]!;
        expect(delivery).toContain("trivial");
        expect(delivery).toContain("just-implement");
        expect(delivery).not.toContain("spike");
      } finally {
        removeTree(root);
      }
    },
    TEST_TIMEOUT_MS,
  );
});
