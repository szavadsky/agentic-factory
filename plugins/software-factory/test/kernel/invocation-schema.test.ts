import { describe, expect, it } from "bun:test";
import { classSchema } from "../../src/kernel/flow-types.js";
import { infraSchema } from "../../src/kernel/infra.js";
import {
  flattenJsonSchema,
  invocationSchemas,
  validateAgainstFlatSchema,
} from "../../src/kernel/invocation-schema.js";
import type { InvocationSchemaContract } from "../../src/kernel/invocation-schema-types.js";
import { holdFileSchema } from "../../src/kernel/mailbox/steer.js";
import {
  KERNEL_TURN_STEPS,
  kernelStepOutcomeContract,
} from "../../src/kernel/outcome.js";
import {
  NARROWED_OUTCOME_SCHEMAS,
  OUTCOME_SCHEMAS,
} from "../../src/kernel/outcome-schemas.js";
import type { OutcomeExpectation } from "../../src/kernel/outcome-types.js";
import { authoredTaskFrontmatterSchema } from "../../src/kernel/prompt-schema.js";
import {
  containsRefOrDefs,
  entryByKind,
  missingDescriptions,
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
    }
  });

  it("offers standalone upscope only to a task turn asked for it", () => {
    const base: InvocationSchemaContract = {
      step: "implement",
      prompt: "implementer",
      expectation: "any",
      outcomeSchema: OUTCOME_SCHEMAS.implement,
      isTaskStep: true,
      taskKind: "development",
    };
    const outcomeOf = (contract: InvocationSchemaContract) =>
      entryByKind(invocationSchemas(contract), "outcome").schema;
    const asked = outcomeOf({ ...base, extraFields: ["upscope"] });
    expect(props(asked).upscope).toBeDefined();
    expect(
      validateAgainstFlatSchema(
        ((asked as SchemaObj).examples as unknown[])[0],
        asked,
      ),
    ).toEqual([]);

    expect(props(outcomeOf(base)).upscope).toBeUndefined();
    expect(
      props(outcomeOf({ ...base, isTaskStep: false, extraFields: ["upscope"] }))
        .upscope,
    ).toBeUndefined();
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

  it("every kernel step and narrowed outcome/deliverable schema is flat, described, and accepts its own example under both validators and refuses a wrong value", () => {
    const deliverableSchemas: Record<
      string,
      { parse: (value: unknown) => unknown }
    > = {
      class: classSchema,
      task: authoredTaskFrontmatterSchema(),
      hold: holdFileSchema,
      infra: infraSchema,
    };
    const contracts: InvocationSchemaContract[] = [
      ...(
        Object.keys(KERNEL_TURN_STEPS) as (keyof typeof KERNEL_TURN_STEPS)[]
      ).map((step) => {
        const contract = kernelStepOutcomeContract(step);
        return {
          step,
          prompt: step,
          expectation: contract.expectation,
          outcomeSchema: contract.schema,
          isTaskStep: false,
        };
      }),
      ...Object.entries(NARROWED_OUTCOME_SCHEMAS).map(
        ([key, outcomeSchema]): InvocationSchemaContract => ({
          step: "implement",
          prompt: key,
          expectation: EXPECTATION_FOR_SCHEMA[key] ?? "any",
          outcomeSchema,
          isTaskStep: true,
          deliverables: ["outcome", "class", "task", "hold", "infra"],
        }),
      ),
    ];
    for (const contract of contracts) {
      for (const entry of invocationSchemas(contract)) {
        const label = `${contract.prompt}/${entry.kind}`;
        const schema = entry.schema as SchemaObj;
        expect(containsRefOrDefs(schema), label).toBe(false);
        expect(missingDescriptions(schema), label).toEqual([]);
        const examples = schema.examples as unknown[];
        expect(examples?.length, label).toBe(1);
        expect(entry.notes, label).toBeUndefined();
        expect(
          validateAgainstFlatSchema(examples[0], entry.schema),
          label,
        ).toEqual([]);
        const required = (schema.required as string[] | undefined)?.[0] ?? "";
        expect(
          validateAgainstFlatSchema(
            { ...(examples[0] as object), [required]: null },
            entry.schema,
          ),
          label,
        ).toContainEqual(
          expect.stringMatching(new RegExp(`^\\$\\.${required}: `)),
        );
        const zod =
          entry.kind === "outcome"
            ? contract.outcomeSchema
            : deliverableSchemas[entry.kind];
        expect(zod, label).toBeDefined();
        expect(() => zod?.parse(examples[0]), label).not.toThrow();
      }
    }
  });
});
