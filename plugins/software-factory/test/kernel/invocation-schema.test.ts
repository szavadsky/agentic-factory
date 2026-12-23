import { describe, expect, it } from "bun:test";
import {
  flattenJsonSchema,
  invocationSchemas,
  validateAgainstFlatSchema,
} from "../../src/kernel/invocation-schema.js";
import type { InvocationSchemaContract } from "../../src/kernel/invocation-schema-types.js";
import {
  KERNEL_TURN_STEPS,
  kernelStepOutcomeContract,
} from "../../src/kernel/outcome.js";
import {
  NARROWED_OUTCOME_SCHEMAS,
  OUTCOME_SCHEMAS,
} from "../../src/kernel/outcome-schemas.js";
import type { OutcomeExpectation } from "../../src/kernel/outcome-types.js";
import { classSchema } from "../../src/kernel/flow-types.js";
import { infraSchema } from "../../src/kernel/infra.js";
import { holdFileSchema } from "../../src/kernel/mailbox/steer.js";
import { authoredTaskFrontmatterSchema } from "../../src/kernel/prompt-schema.js";
import {
  containsRefOrDefs,
  props,
  type SchemaObj,
} from "./invocation-schema-helpers.js";

const EXPECTATION_FOR_SCHEMA: Record<string, OutcomeExpectation> = {
  general: "any",
  implement: "any",
  review: "review",
  adjudication: "review",
  qa: "qa",
  architect: "architect",
  pm: "any",
  "plan-checker": "any",
  "plan-review": "any",
  packprep: "any",
  planreturn: "any",
};

function items(node: unknown): SchemaObj | undefined {
  if (!node || typeof node !== "object") return undefined;
  const it = (node as SchemaObj).items;
  return it && typeof it === "object" ? (it as SchemaObj) : undefined;
}

function missingDescriptions(node: SchemaObj, prefix = ""): string[] {
  const missing: string[] = [];
  for (const [name, child] of Object.entries(props(node))) {
    const childPath = prefix ? `${prefix}.${name}` : name;
    if (
      typeof child.description !== "string" ||
      child.description.trim() === ""
    ) {
      missing.push(childPath);
    }
    missing.push(...missingDescriptions(child, childPath));
  }
  const it = items(node);
  if (it) missing.push(...missingDescriptions(it, prefix));
  for (const key of ["anyOf", "oneOf", "allOf"] as const) {
    const branches = node[key];
    if (!Array.isArray(branches)) continue;
    for (const branch of branches) {
      if (branch && typeof branch === "object") {
        missing.push(...missingDescriptions(branch as SchemaObj, prefix));
      }
    }
  }
  return missing;
}

function entryByKind(
  entries: ReturnType<typeof invocationSchemas>,
  kind: string,
) {
  const found = entries.find((entry) => entry.kind === kind);
  if (!found) throw new Error(`missing schema entry for kind "${kind}"`);
  return found;
}

describe("flattenJsonSchema", () => {
  it("inlines #/$defs references and strips $defs", () => {
    const flattened = flattenJsonSchema({
      type: "object",
      properties: {
        item: { $ref: "#/$defs/leaf", description: "overridden" },
      },
      $defs: {
        leaf: {
          type: "object",
          properties: {
            nested: { $ref: "#/$defs/tag" },
          },
          required: ["nested"],
        },
        tag: { type: "string", minLength: 1 },
      },
    }) as SchemaObj;
    expect(containsRefOrDefs(flattened)).toBe(false);
    const item = props(flattened).item!;
    expect(item.description).toBe("overridden");
    expect(props(item).nested?.type).toBe("string");
    expect(props(item).nested?.minLength).toBe(1);
  });

  it("throws on circular #/$defs references", () => {
    expect(() =>
      flattenJsonSchema({
        $ref: "#/$defs/a",
        $defs: {
          a: { type: "object", properties: { next: { $ref: "#/$defs/b" } } },
          b: { type: "object", properties: { next: { $ref: "#/$defs/a" } } },
        },
      }),
    ).toThrow(/circular schema reference/);
  });
});

describe("invocationSchemas narrowing", () => {
  it("narrows architect and subarchitect schemas: no upscope, no dismiss, no forward, decision required", () => {
    for (const step of ["architect", "subarchitect"] as const) {
      const contract = kernelStepOutcomeContract(step);
      const entries = invocationSchemas({
        step,
        prompt: step,
        expectation: contract.expectation,
        outcomeSchema: contract.schema,
        isTaskStep: false,
      });
      const outcome = entryByKind(entries, "outcome");
      const schema = outcome.schema as SchemaObj;
      expect(containsRefOrDefs(schema)).toBe(false);
      expect(missingDescriptions(schema)).toEqual([]);
      const rootProps = props(schema);
      expect(rootProps.forward).toBeUndefined();
      expect(rootProps.upscope).toBeUndefined();
      expect(rootProps.changeSummary).toBeUndefined();
      expect(rootProps.cicdConcern).toBeUndefined();
      expect(rootProps.status?.enum).not.toContain("upscope");
      const concernProps = props(items(rootProps.concerns));
      expect(concernProps.dismiss).toBeUndefined();
      expect(concernProps.kind?.enum).not.toContain("upscope");
      expect(schema.required).toContain("decision");
      const example = (schema.examples as unknown[])[0];
      expect(validateAgainstFlatSchema(example, outcome.schema)).toEqual([]);
      expect(() => OUTCOME_SCHEMAS.architect.parse(example)).not.toThrow();
    }
  });

  it("exposes standalone upscope only on the last agent of a standalone task", () => {
    const base: InvocationSchemaContract = {
      step: "implement",
      prompt: "implementer",
      expectation: "any",
      outcomeSchema: OUTCOME_SCHEMAS.implement,
      isTaskStep: true,
      taskKind: "development",
    };
    const standaloneLast = entryByKind(
      invocationSchemas({ ...base, lastAgent: true, frontClass: "task" }),
      "outcome",
    );
    expect(props(standaloneLast.schema).upscope).toBeDefined();
    expect(
      validateAgainstFlatSchema(
        ((standaloneLast.schema as SchemaObj).examples as unknown[])[0],
        standaloneLast.schema,
      ),
    ).toEqual([]);

    const viaExtra = entryByKind(
      invocationSchemas({ ...base, extraFields: ["upscope"] }),
      "outcome",
    );
    expect(props(viaExtra.schema).upscope).toBeDefined();

    const architectPlanLast = entryByKind(
      invocationSchemas({ ...base, lastAgent: true, frontClass: "bigger" }),
      "outcome",
    );
    expect(props(architectPlanLast.schema).upscope).toBeUndefined();

    const architectPlanUnspecified = entryByKind(
      invocationSchemas({ ...base, lastAgent: true }),
      "outcome",
    );
    expect(props(architectPlanUnspecified.schema).upscope).toBeUndefined();

    const standaloneNotLast = entryByKind(
      invocationSchemas({ ...base, lastAgent: false, frontClass: "trivial" }),
      "outcome",
    );
    expect(props(standaloneNotLast.schema).upscope).toBeUndefined();
  });

  it("keeps dismiss on review and drops changes verdict on lastCall for review and qa", () => {
    const review = entryByKind(
      invocationSchemas({
        step: "review",
        prompt: "reviewer",
        expectation: "review",
        outcomeSchema: OUTCOME_SCHEMAS.review,
        isTaskStep: true,
        lastCall: true,
      }),
      "outcome",
    );
    expect(props(items(props(review.schema).concerns)).dismiss).toBeDefined();
    expect(props(review.schema).verdict?.enum).not.toContain("changes");

    const qa = entryByKind(
      invocationSchemas({
        step: "qa",
        prompt: "qa",
        expectation: "qa",
        outcomeSchema: OUTCOME_SCHEMAS.qa,
        isTaskStep: true,
        lastCall: true,
      }),
      "outcome",
    );
    expect(props(props(qa.schema).qa).verdict?.enum).not.toContain("changes");
  });

  it("keeps changeSummary and cicdConcern on development implementer, drops both on spike implementer", () => {
    const dev = entryByKind(
      invocationSchemas({
        step: "implement",
        prompt: "implementer",
        expectation: "any",
        outcomeSchema: OUTCOME_SCHEMAS.implement,
        isTaskStep: true,
        taskKind: "development",
        requireChangeSummary: true,
      }),
      "outcome",
    );
    expect(props(dev.schema).changeSummary).toBeDefined();
    expect(props(dev.schema).cicdConcern).toBeDefined();

    const spike = entryByKind(
      invocationSchemas({
        step: "implement",
        prompt: "implementer",
        expectation: "any",
        outcomeSchema: OUTCOME_SCHEMAS.implement,
        isTaskStep: true,
        taskKind: "spike",
        requireChangeSummary: false,
      }),
      "outcome",
    );
    expect(props(spike.schema).changeSummary).toBeUndefined();
    expect(props(spike.schema).cicdConcern).toBeUndefined();
  });

  it("emits deliverable schemas for front and pm and narrows epicsAttributable and hold.closedSeq", () => {
    const front = invocationSchemas({
      step: "front",
      prompt: "front",
      expectation: kernelStepOutcomeContract("front").expectation,
      outcomeSchema: kernelStepOutcomeContract("front").schema,
      isTaskStep: false,
    });
    expect(front.map((entry) => entry.kind)).toEqual([
      "outcome",
      "class",
      "task",
    ]);
    const frontTask = entryByKind(front, "task").schema as SchemaObj;
    expect(props(frontTask).kind).toBeUndefined();
    expect(props(frontTask).flow).toBeUndefined();
    expect(frontTask.required).toContain("type");

    const pmNoEpics = invocationSchemas({
      step: "pm",
      prompt: "pm",
      expectation: kernelStepOutcomeContract("pm").expectation,
      outcomeSchema: kernelStepOutcomeContract("pm").schema,
      isTaskStep: false,
      epicsAttributable: false,
    });
    expect(pmNoEpics.map((entry) => entry.kind)).toEqual([
      "outcome",
      "task",
      "hold",
    ]);
    expect(
      props(items(props(entryByKind(pmNoEpics, "outcome").schema).steerRoutes))
        .epics,
    ).toBeUndefined();
    expect(
      props(entryByKind(pmNoEpics, "hold").schema).closedSeq,
    ).toBeUndefined();

    const pmWithEpics = invocationSchemas({
      step: "pm",
      prompt: "pm",
      expectation: kernelStepOutcomeContract("pm").expectation,
      outcomeSchema: kernelStepOutcomeContract("pm").schema,
      isTaskStep: false,
      epicsAttributable: true,
    });
    expect(
      props(
        items(props(entryByKind(pmWithEpics, "outcome").schema).steerRoutes),
      ).epics,
    ).toBeDefined();
  });

  it("every kernel step and narrowed outcome/deliverable schema is flat, described, and accepts its own example", () => {
    for (const step of Object.keys(
      KERNEL_TURN_STEPS,
    ) as (keyof typeof KERNEL_TURN_STEPS)[]) {
      const contract = kernelStepOutcomeContract(step);
      const entries = invocationSchemas({
        step,
        prompt: step,
        expectation: contract.expectation,
        outcomeSchema: contract.schema,
        isTaskStep: false,
      });
      for (const entry of entries) {
        const schema = entry.schema as SchemaObj;
        expect(containsRefOrDefs(schema), `${step}/${entry.kind}`).toBe(false);
        expect(missingDescriptions(schema), `${step}/${entry.kind}`).toEqual(
          [],
        );
        const examples = schema.examples as unknown[];
        expect(examples?.length, `${step}/${entry.kind}`).toBe(1);
        expect(
          validateAgainstFlatSchema(examples[0], entry.schema),
          `${step}/${entry.kind}`,
        ).toEqual([]);
      }
    }
    for (const [key, schemaZod] of Object.entries(NARROWED_OUTCOME_SCHEMAS)) {
      const entries = invocationSchemas({
        step: "implement",
        prompt: key,
        expectation: EXPECTATION_FOR_SCHEMA[key] ?? "any",
        outcomeSchema: schemaZod,
        isTaskStep: true,
        deliverables: ["outcome", "class", "task", "hold", "infra"],
      });
      for (const entry of entries) {
        const schema = entry.schema as SchemaObj;
        expect(containsRefOrDefs(schema), `${key}/${entry.kind}`).toBe(false);
        expect(missingDescriptions(schema), `${key}/${entry.kind}`).toEqual([]);
        const examples = schema.examples as unknown[];
        expect(examples?.length, `${key}/${entry.kind}`).toBe(1);
        expect(
          validateAgainstFlatSchema(examples[0], entry.schema),
          `${key}/${entry.kind}`,
        ).toEqual([]);
      }
    }
  });

  it("every emitted example parses with its source Zod schema, not only the flat validator", () => {
    const deliverableSchemas: Record<
      string,
      { parse: (value: unknown) => unknown }
    > = {
      class: classSchema,
      task: authoredTaskFrontmatterSchema(),
      hold: holdFileSchema,
      infra: infraSchema,
    };
    const checkExamples = (
      label: string,
      entries: ReturnType<typeof invocationSchemas>,
      outcomeSchema: { parse: (value: unknown) => unknown },
    ) => {
      for (const entry of entries) {
        const zod =
          entry.kind === "outcome"
            ? outcomeSchema
            : deliverableSchemas[entry.kind];
        expect(zod, `${label}/${entry.kind}`).toBeDefined();
        if (!zod) continue;
        const examples = (entry.schema as SchemaObj).examples as unknown[];
        expect(examples?.length, `${label}/${entry.kind}`).toBe(1);
        expect(
          () => zod.parse(examples[0]),
          `${label}/${entry.kind}`,
        ).not.toThrow();
      }
    };
    for (const step of Object.keys(
      KERNEL_TURN_STEPS,
    ) as (keyof typeof KERNEL_TURN_STEPS)[]) {
      const contract = kernelStepOutcomeContract(step);
      const entries = invocationSchemas({
        step,
        prompt: step,
        expectation: contract.expectation,
        outcomeSchema: contract.schema,
        isTaskStep: false,
      });
      checkExamples(step, entries, contract.schema);
    }
    for (const [key, schemaZod] of Object.entries(NARROWED_OUTCOME_SCHEMAS)) {
      const entries = invocationSchemas({
        step: "implement",
        prompt: key,
        expectation: EXPECTATION_FOR_SCHEMA[key] ?? "any",
        outcomeSchema: schemaZod,
        isTaskStep: true,
        deliverables: ["outcome", "class", "task", "hold", "infra"],
      });
      checkExamples(key, entries, schemaZod);
    }
  });
});
