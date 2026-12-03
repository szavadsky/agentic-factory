import { describe, expect, it } from "bun:test";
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
import { dryRunPrompts } from "../src/kernel/prompt-dry-run.js";
import { taskTypesVar, tierNamesVar } from "../src/kernel/prompt-schema.js";
import { loadPrompts } from "../src/kernel/prompts.js";
import type { ProcessConfig } from "../src/kernel/types.js";
import { makeTmp } from "./helpers/tmp.js";
import { TEST_BOUNDARY } from "./kernel/helpers.js";

describe("prompts: config names", () => {
  it("renders one block per group in group order, each type under its own group", () => {
    expect(
      taskTypesVar(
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
      ),
    ).toBe(
      [
        "delivery — issue when: the work merges",
        "- development (flow: implement-review, kind: development, schema: outcome, use when: work that lands after review)",
        "- trivial (flow: just-implement, kind: development, schema: outcome, use when: a small fully understood change)",
        "",
        "knowledge — issue when: a decision needs a finding",
        "- spike (flow: spike, kind: spike, schema: outcome, use when: a question only evidence answers)",
      ].join("\n"),
    );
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
    expect(
      taskTypesVar(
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
      ),
    ).toBe(
      "g — issue when: any\n- fact-finder (flow: fact-find, kind: spike, schema: outcome, nogit: true, use when: research a library)",
    );
  });

  it("marks a promote type in the rendered catalog", () => {
    expect(
      taskTypesVar(
        {
          promote: {
            flow: "spike",
            kind: "spike",
            schema: "outcome",
            group: "g",
            nogit: true,
            promote: true,
            useWhen: "a build must be promoted",
          },
        },
        GROUPS,
      ),
    ).toBe(
      "g — issue when: any\n- promote (flow: spike, kind: spike, schema: outcome, nogit: true, promote: true, use when: a build must be promoted)",
    );
  });
}

function registerFrontClassTypes(): void {
  it("renders every configured development type a front class may write", () => {
    expect(
      frontClassTypesVar({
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
      }),
    ).toBe("`trivial` for trivial, `feature` or `development` for task");
    expect(frontClassTypesVar({})).toBe("none for trivial, none for task");
  });

  it("has no task type for a class whose only development flow is the trivial one", () => {
    expect(
      frontClassTypesVar({
        trivial: {
          flow: FRONT_TRIVIAL_FLOW,
          kind: "development",
          schema: "outcome",
          group: "g",
          useWhen: "a small fully understood change",
        },
      }),
    ).toBe("`trivial` for trivial, none for task");
  });
}

describe("prompts: configured use-when", () => {
  it("renders a repo's own use-when to the architect, PM and checker", () => {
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
      const configured =
        "- development (flow: implement-review, kind: development, schema: outcome, use when: touches the billing ledger)";
      for (const name of ["architect", "pm", "plan-checker"]) {
        expect(
          renders.get(name),
          `dry-run has no render for ${name}`,
        ).toContain(configured);
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("renders the shipped noqa use-when to the planners and front", () => {
    const root = makeTmp("prompts-noqa-");
    try {
      const configs = loadConfigs(root);
      const renders = new Map(
        dryRunPrompts(configs, root).map((render) => [
          render.name,
          render.text,
        ]),
      );
      const expected = `- noqa (flow: noqa, kind: development, schema: outcome, use when: ${configs.process.taskTypes.noqa!.useWhen})`;
      for (const name of ["architect", "pm", "plan-checker", "front"]) {
        expect(
          renders.get(name),
          `dry-run has no render for ${name}`,
        ).toContain(expected);
      }
      expect(renders.get("front-type")).toContain("`noqa`");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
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

  it("fills the outcome partial from the schema without turn vars", () => {
    const rendered = libraryWithConfig({}).render("outcome", {});
    expect(rendered).toContain("A complete outcome for this step:");
    expect(rendered).toContain("status: done");
    expect(rendered).toContain("replies:");
    expect(rendered).not.toContain("status: done |");
    expect(rendered).not.toContain("{{");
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
    }).render("task-frontmatter", {});
    expect(rendered).toContain(
      "type: one of the configured task types; it supplies flow, kind and schema",
    );
    expect(rendered).toContain(
      "g — issue when: any work\n- development (flow: implement-review, kind: development, schema: outcome, use when: work that lands after review)\n- spike (flow: spike, kind: spike, schema: outcome, use when: a question only evidence answers)",
    );
    expect(rendered).toContain("Configured tiers: escalation.");
    expect(rendered).not.toContain("{{");
  });

  it("requires the new variables on the authoring roles", () => {
    const lib = libraryWithConfig();
    expect(lib.placeholders("front")).toEqual(
      expect.arrayContaining([
        "outcome_schema",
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
        "outcome_schema",
      ]),
    );
    expect(lib.placeholders("pm")).toEqual(
      expect.arrayContaining([
        "outcome_schema",
        "task_frontmatter",
        "task_types",
        "tiers",
      ]),
    );
    expect(lib.placeholders("pm")).not.toContain("class_types");
    expect(lib.placeholders("architect")).toEqual(
      expect.arrayContaining(["outcome_schema", "task_types", "tiers"]),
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

const PROMPTS_DIR = path.join(import.meta.dir, "..", "prompts");

/** Names the kernel itself owns: a task kind, the steer route, the front class. */
const KERNEL_KINDS = ["development", "spike"];
const STEER_ROUTES = ["spike"];
const FRONT_CLASSES = ["trivial"];

describe("prompts: task type groups", () => {
  it("renders one block per group, in config order, in the architect, PM and plan-checker prompts", () => {
    const root = makeTmp("prompts-groups-");
    try {
      const configs = loadConfigs(root);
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
        const heads = groups.map((group) =>
          text!.indexOf(`${group} — issue when:`),
        );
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
      expect(delivery).toContain("- trivial (flow: just-implement");
      expect(delivery).not.toContain("- spike (");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps prompts free of configured type names beyond the kernel kind, steer route and front class", () => {
    const root = makeTmp("prompts-guard-");
    try {
      const allowed = new Set([
        ...KERNEL_KINDS,
        ...STEER_ROUTES,
        ...FRONT_CLASSES,
      ]);
      const names = Object.keys(loadConfigs(root).process.taskTypes).filter(
        (name) => !allowed.has(name),
      );
      expect(names.length).toBeGreaterThan(0);
      const offences: string[] = [];
      for (const file of fs.readdirSync(PROMPTS_DIR)) {
        // VARIABLES.md documents variables, not a prompt a model reads.
        if (!file.endsWith(".md") || file === "VARIABLES.md") continue;
        // `promote: true` is a flag key of any type, not the type's name.
        const text = fs
          .readFileSync(path.join(PROMPTS_DIR, file), "utf8")
          .replaceAll("promote: true", "");
        for (const name of names) {
          const escaped = name.replace(/[-/\\^$*+?.()|[\]{}]/g, "\\$&");
          if (new RegExp(`(?<![\\w-])${escaped}(?![\\w-])`).test(text)) {
            offences.push(`${file}: ${name}`);
          }
        }
      }
      expect(offences).toEqual([]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
