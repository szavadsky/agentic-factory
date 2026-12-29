import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import {
  defaultFieldDescriptions,
  FIELD_SCHEMA_FAMILIES,
  fieldBijectionProblems,
  fieldDescribedJsonSchema,
  fieldDescriptionsFromDir,
  fieldDescriptionsFromLibrary,
  undescribedFieldFiles,
} from "../../src/kernel/field-descriptions.js";
import type { FieldDescriptionSource } from "../../src/kernel/field-descriptions-types.js";
import { invocationSchemas } from "../../src/kernel/invocation-schema.js";
import { OUTCOME_SCHEMAS } from "../../src/kernel/outcome-schemas.js";
import { loadPromptLibrary } from "../../src/kernel/prompts-library.js";
import { taskFrontmatterVar } from "../../src/kernel/prompt-schema.js";
import { writeKernelSchemas } from "../../src/kernel/schemas.js";
import { makeTmp } from "../helpers/tmp.js";
import { missingDescriptions } from "../kernel/invocation-schema-helpers.js";

interface JsonSchema {
  description?: string;
  properties?: Record<string, JsonSchema>;
  items?: JsonSchema;
  anyOf?: JsonSchema[];
  oneOf?: JsonSchema[];
  allOf?: JsonSchema[];
}

/** A source that labels every field with its family and path, no files needed. */
const markerSource: FieldDescriptionSource = {
  entries: () => [],
  render: (family, field) => `marker ${family}.${field}`,
};

function hasDescription(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(hasDescription);
  if (value === null || typeof value !== "object") return false;
  return Object.entries(value).some(
    ([key, child]) => key === "description" || hasDescription(child),
  );
}

function readSchema(out: string, file: string): JsonSchema {
  return JSON.parse(
    fs.readFileSync(path.join(out, file), "utf8"),
  ) as JsonSchema;
}

function writeFixtureField(prompts: string, field: string, text: string): void {
  const file = path.join(prompts, "include/fields", field);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, "utf8");
}

describe("demarcation field descriptions", () => {
  it("describes every property of the demarcation schemas", () => {
    const out = makeTmp("factory-field-schemas-");
    writeKernelSchemas(out);
    const files = [
      "task.schema.json",
      "outcome.schema.json",
      "qa.schema.json",
      "hold.schema.json",
      "class.schema.json",
      "infra.schema.json",
      ...fs.readdirSync(out).filter((file) => file.startsWith("outcome-")),
    ];
    for (const file of files) {
      expect(missingDescriptions(readSchema(out, file)), file).toEqual([]);
    }
  });

  it("attaches descriptions from a supplied source, including nested families", () => {
    const out = makeTmp("factory-field-source-");
    writeKernelSchemas(out, markerSource);
    expect(
      readSchema(out, "task.schema.json").properties?.slug?.description,
    ).toBe("marker task.slug");
    expect(
      readSchema(out, "outcome.schema.json").properties?.status?.description,
    ).toBe("marker outcome.status");
    expect(
      readSchema(out, "outcome-review.schema.json").properties
        ?.gateAdjudications?.items?.properties?.disposition?.description,
    ).toBe("marker gate-adjudication.disposition");
  });

  it("renders field files from a prompts fixture, dotted paths included", () => {
    const root = makeTmp("factory-field-fixture-");
    const prompts = path.join(root, "prompts");
    writeFixtureField(prompts, "task/slug.md", "Fixture slug \n");
    writeFixtureField(prompts, "task/concerns.kind.md", "Fixture kind\n");
    writeFixtureField(prompts, "task/concerns.md", "Fixture concerns\n");
    const source = fieldDescriptionsFromDir(prompts);
    expect(source.render("task", "slug")).toBe("Fixture slug \n");
    const custom = z.object({
      slug: z.string(),
      concerns: z.array(z.object({ kind: z.string() })),
    });
    const described = fieldDescribedJsonSchema(custom, "task", source);
    expect(
      (described.properties as Record<string, { description?: string }>).slug
        ?.description,
    ).toBe("Fixture slug");
    expect(
      (
        described.properties as Record<
          string,
          {
            items?: { properties?: Record<string, { description?: string }> };
          }
        >
      ).concerns?.items?.properties?.kind?.description,
    ).toBe("Fixture kind");
  });

  it.each([
    ["fails to render", "Broken {{ nope }}\n"],
    ["renders empty", " \n\t\n"],
  ])(
    "falls back to shipped prose when a field overlay %s without using a lower overlay",
    (_label, overlayText) => {
      const root = makeTmp("factory-field-overlay-fallback-");
      const builtin = path.join(root, "builtin");
      const top = path.join(root, "top");
      const lower = path.join(root, "lower");
      writeFixtureField(builtin, "task/slug.md", "Shipped slug\n");
      writeFixtureField(top, "task/slug.md", overlayText);
      writeFixtureField(lower, "task/slug.md", "Lower overlay slug\n");
      const library = loadPromptLibrary({
        builtinDir: builtin,
        overrideDirs: [top, lower],
      });
      const source = fieldDescriptionsFromLibrary(library);
      const shippedSlug = defaultFieldDescriptions().render("task", "slug");
      expect(shippedSlug).toBeTruthy();
      expect(source.render("task", "slug")).toBe(shippedSlug);
      expect(source.render("task", "slug")).not.toBe("Lower overlay slug\n");
      expect(undescribedFieldFiles(library)).toContain(
        "include/fields/task/slug.md",
      );
      const described = fieldDescribedJsonSchema(
        z.object({ slug: z.string() }),
        "task",
        source,
      );
      expect(
        (described.properties as Record<string, { description?: string }>).slug
          ?.description,
      ).toBe(shippedSlug?.trim());
    },
  );

  it("lets a sound overlay field win", () => {
    const root = makeTmp("factory-field-overlay-sound-");
    const builtin = path.join(root, "builtin");
    const top = path.join(root, "top");
    writeFixtureField(builtin, "task/slug.md", "Shipped slug\n");
    writeFixtureField(top, "task/slug.md", "Overlay slug\n");
    const library = loadPromptLibrary({
      builtinDir: builtin,
      overrideDirs: [top],
    });
    const source = fieldDescriptionsFromLibrary(library);
    expect(source.render("task", "slug")).toBe("Overlay slug\n");
    expect(undescribedFieldFiles(library)).not.toContain(
      "include/fields/task/slug.md",
    );
  });

  it("renders a field with the values each turn accepts, through one source", () => {
    const prompts = path.join(makeTmp("factory-field-offered-"), "prompts");
    for (const field of ["status", "ending.ending", "verdict", "summary"]) {
      writeFixtureField(
        prompts,
        `outcome/${field}.md`,
        'offered: {{ offered | join: " " }}\n',
      );
    }
    const source = fieldDescriptionsFromDir(prompts);
    const endingDescriptions = (isTaskStep: boolean, lastCall: boolean) => {
      const [entry] = invocationSchemas(
        {
          prompt: "reviewer",
          expectation: "review",
          isTaskStep,
          lastCall,
          outcomeSchema: OUTCOME_SCHEMAS.review,
          deliverables: ["outcome"],
        },
        source,
      );
      const properties = (entry!.schema as JsonSchema).properties!;
      const endingBranches = (
        properties.ending as
          | { oneOf?: { properties?: { ending?: { description?: string } } }[] }
          | undefined
      )?.oneOf?.map((branch) => branch.properties?.ending?.description);
      return {
        endingBranches,
        verdict: properties.verdict?.description,
        summary: properties.summary?.description,
      };
    };
    expect(endingDescriptions(true, false)).toEqual({
      endingBranches: ["offered: integrate", "offered: no-commit"],
      verdict: "offered: approve changes reject",
      summary: "offered:",
    });
    expect(endingDescriptions(true, true)).toEqual({
      endingBranches: [
        "offered: integrate",
        "offered: no-commit",
        "offered: do-not-integrate",
      ],
      verdict: "offered: approve reject",
      summary: "offered:",
    });
    expect(endingDescriptions(false, true).endingBranches).toBeUndefined();

    const [nonTask] = invocationSchemas(
      {
        prompt: "steward",
        expectation: "any",
        isTaskStep: false,
        lastCall: false,
        outcomeSchema: OUTCOME_SCHEMAS.general,
        deliverables: ["outcome"],
      },
      source,
    );
    expect(
      (nonTask!.schema as JsonSchema).properties?.status?.description,
    ).toBe("offered: done blocked failed");
  });

  it("renders the task skeleton through the supplied source", () => {
    expect(taskFrontmatterVar(markerSource)).toContain("marker task.slug");
  });

  it("keeps every raw demarcation Zod schema free of descriptions", () => {
    for (const [family, schemas] of Object.entries(FIELD_SCHEMA_FAMILIES)) {
      for (const schema of schemas) {
        expect(
          hasDescription(z.toJSONSchema(schema as z.ZodType)),
          family,
        ).toBe(false);
      }
    }
  });

  it("fails bijection on a missing field file", () => {
    const shipped = defaultFieldDescriptions();
    const source: FieldDescriptionSource = {
      entries: () =>
        shipped
          .entries()
          .filter(
            (entry) => !(entry.family === "task" && entry.field === "slug"),
          ),
      render: (family, field) =>
        family === "task" && field === "slug"
          ? undefined
          : shipped.render(family, field),
    };
    expect(fieldBijectionProblems(source)).toEqual([
      "field bijection: missing field file include/fields/task/slug.md",
    ]);
    const out = makeTmp("factory-field-missing-");
    writeKernelSchemas(out, source);
    const task = readSchema(out, "task.schema.json").properties;
    expect(task?.slug).toBeDefined();
    expect(task?.slug?.description).toBeUndefined();
    expect(task?.title?.description).toBeDefined();
  });

  it("fails bijection on an orphan field file", () => {
    const shipped = defaultFieldDescriptions();
    const source: FieldDescriptionSource = {
      entries: () => [
        ...shipped.entries(),
        {
          family: "outcome",
          field: "notAField",
          file: "include/fields/outcome/notAField.md",
        },
      ],
      render: (family, field) => shipped.render(family, field),
    };
    expect(fieldBijectionProblems(source)).toEqual([
      "field bijection: orphan field file include/fields/outcome/notAField.md",
    ]);
  });
});
