import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadConfigs } from "../src/kernel/config.js";
import { frontClassTypesVar } from "../src/kernel/front-type.js";
import { dryRunPrompts } from "../src/kernel/prompt-dry-run.js";
import { taskTypesVar, tierNamesVar } from "../src/kernel/prompt-schema.js";
import { loadPrompts } from "../src/kernel/prompts.js";
import type { FlowDefinition, ProcessConfig } from "../src/kernel/types.js";
import { disposeTree, makeTmp } from "./helpers/tmp.js";
import { TEST_BOUNDARY } from "./kernel/helpers.js";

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
    expect(flagged).toContain("may finish with no commit; never merges");
    expect(plain).not.toContain("nogit");
    expect(plain).not.toContain("never merges");
  });

  it("renders a nogit development type as merging when it changes the tree", () => {
    const rendered = taskTypesVar(
      {
        analysis: {
          flow: "implement-review",
          kind: "development",
          schema: "outcome",
          group: "g",
          nogit: true,
          useWhen: "analyse a change",
        },
      },
      GROUPS,
    );
    expect(rendered).toContain("analysis");
    expect(rendered).toContain(
      "may finish with no commit; merges when it changes the tree",
    );
    expect(rendered).not.toContain("never merges");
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
    expect(flagged).toContain(
      "operator barrier: never runs its flow; never merges",
    );
    expect(plain).not.toContain("promote");
  });
}

function registerFrontClassTypes(): void {
  const twoSteps: FlowDefinition = {
    steps: [
      { id: "implement", prompt: "implementer", alias: "implementer" },
      { id: "review", prompt: "reviewer", alias: "reviewer", review: true },
    ],
  };
  const oneStep: FlowDefinition = {
    steps: [{ id: "implement", prompt: "implementer", alias: "implementer" }],
  };
  const flows = {
    feature: twoSteps,
    "implement-review": twoSteps,
    "just-implement": oneStep,
    spike: twoSteps,
  };

  it("renders every configured development type a front class may write", () => {
    const rendered = frontClassTypesVar(
      {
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
          flow: "just-implement",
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
      },
      flows,
    );
    for (const value of ["trivial", "feature", "development"]) {
      expect(rendered).toContain(value);
    }
    expect(rendered).not.toContain("spike");
    const order = ["trivial", "feature", "development"].map((value) =>
      rendered.indexOf(value),
    );
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    const empty = frontClassTypesVar({}, {});
    expect(empty).toContain("none");
    expect(empty).not.toContain("feature");
  });

  it("has no task type for a class whose only development flow is the trivial one", () => {
    const rendered = frontClassTypesVar(
      {
        trivial: {
          flow: "just-implement",
          kind: "development",
          schema: "outcome",
          group: "g",
          useWhen: "a small fully understood change",
        },
      },
      { "just-implement": oneStep },
    );
    expect(rendered).toContain("trivial");
    expect(rendered).toContain("none");
    expect(rendered).not.toContain("feature");
    expect(rendered).not.toContain("development");
  });
}

describe("prompts: configured use-when", () => {
  it("renders a repo's own use-when to the architect, PM and checker", () => {
    const root = makeTmp("prompts-use-when-");
    fs.mkdirSync(path.join(root, ".factory"), { recursive: true });
    fs.writeFileSync(
      path.join(root, ".factory/process.yaml"),
      "taskTypes:\n  development:\n    flow: implement-review\n    kind: development\n    schema: outcome\n    group: delivery\n    nogit: true\n    useWhen: touches the billing ledger\n",
    );
    try {
      const renders = new Map(
        dryRunPrompts(loadConfigs(root), root).map((render) => [
          render.name,
          render.text,
        ]),
      );
      for (const name of [
        "architect",
        "pm",
        "plan-checker",
        "front",
        "front-type",
      ]) {
        const text =
          name === "pm"
            ? `${renders.get(name) ?? ""}\n${renders.get("pm-mode") ?? ""}`
            : renders.get(name);
        expect(text, `dry-run has no render for ${name}`).toContain(
          "touches the billing ledger",
        );
        expect(text, `dry-run has no render for ${name}`).toContain(
          "may finish with no commit; merges when it changes the tree",
        );
      }
    } finally {
      disposeTree(root);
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

  it("fills the outcome example default from the schema", () => {
    const body = libraryWithConfig({}).defaults.outcome_schema;
    expect(body).toContain("ending: integrate");
    expect(body).not.toContain("status:");
    expect(body).toContain("replies:");
  });

  return { TASK_TYPES, libraryWithConfig };
}

function promptsSchemaDefaultsPart2(
  scope: ReturnType<typeof promptsSchemaDefaultsPart1>,
) {
  const { libraryWithConfig, TASK_TYPES } = scope;
  it("fills the task authoring defaults from schema and config", () => {
    const { task_frontmatter, task_types, tiers } = libraryWithConfig(
      TASK_TYPES,
      { escalation: {} },
    ).defaults;
    const rendered = `${task_frontmatter}\n${task_types}\n${tiers}`;
    for (const value of [
      "work that lands after review",
      "a question only evidence answers",
      "escalation",
    ]) {
      expect(rendered).toContain(value);
    }
    expect(rendered).not.toContain("{{");
  });
}
