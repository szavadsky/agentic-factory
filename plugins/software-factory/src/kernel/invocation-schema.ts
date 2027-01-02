/**
 * Per-invocation flat JSON Schema rendered as YAML, narrowed to what one turn
 * actually accepts, described from the prompt field files, and carrying a
 * root `examples` entry.
 */

import { stringify as stringifyYaml } from "yaml";
import { z } from "zod";
import { isJsonObject } from "../core/json.js";
import {
  defaultFieldDescriptions,
  fieldDescribedJsonSchema,
} from "./field-descriptions.js";
import type {
  FieldDescriptionSource,
  FieldSchemaFamily,
} from "./field-descriptions-types.js";
import { classSchema } from "./flow-types.js";
import { infraSchema } from "./infra.js";
import type {
  InvocationDeliverableKind,
  InvocationSchemaContract,
  InvocationSchemaEntry,
  OutcomeOffer,
} from "./invocation-schema-types.js";
import type { JsonNode } from "./json-schema-types.js";
import { holdFileSchema } from "./mailbox/steer.js";
import { outcomeExamples } from "./outcome-example.js";
import {
  NARROWED_OUTCOME_SCHEMAS,
  OUTCOME_SCHEMAS,
} from "./outcome-schemas.js";
import { outputKindForName } from "./output-kind.js";
import { authoredTaskFrontmatterSchema } from "./prompt-schema.js";
import { qaReportSchema } from "./qa-types.js";
import {
  concernSchema,
  nonLastReviewEndingSchema,
  outcomeRoleFields,
  steerRouteEntrySchema,
} from "./types/outcome.js";
import type { Outcome } from "./types.js";

export type {
  InvocationDeliverableKind,
  InvocationSchemaContract,
  InvocationSchemaEntry,
} from "./invocation-schema-types.js";

type RawNode = Record<string, unknown>;

const LOCAL_REF_PREFIX = "#/$defs/";

const CLASS_EXAMPLE = { class: "trivial", slug: "example-task" };
const TASK_EXAMPLE = {
  slug: "example-task",
  title: "Example task title",
  type: "development",
  deps: [],
  revision: 1,
};
const HOLD_EXAMPLE = { slugs: [], goal: false };
const INFRA_EXAMPLE = {
  gates: [
    {
      name: "tests",
      command: "bun test",
      tier: "fast",
      status: "green",
      flaky: false,
    },
  ],
};

/** Default structured deliverables for a step and prompt name. */
export function deliverablesForStep(
  step: string,
  promptName?: string,
): readonly InvocationDeliverableKind[] {
  if (step === "front") return ["outcome", "class", "task"];
  if (step === "pm") return ["outcome", "task", "hold"];
  if (step === "front-type" || promptName === "front-type") {
    return ["outcome", "task"];
  }
  if (step === "infra" || promptName === "infra") {
    return ["outcome", "infra"];
  }
  return ["outcome"];
}

/** Step-relative YAML schema file path for one deliverable kind. */
export function invocationSchemaFile(kind: InvocationDeliverableKind): string {
  return `schemas/${kind}.schema.yaml`;
}

function resolveLocalRef(
  value: RawNode,
  ref: string,
  defs: RawNode,
  stack: ReadonlySet<string>,
  clone: (input: unknown, nextStack: ReadonlySet<string>) => unknown,
): RawNode {
  const name = ref.slice(LOCAL_REF_PREFIX.length);
  if (stack.has(name)) {
    throw new Error(`circular schema reference ${LOCAL_REF_PREFIX}${name}`);
  }
  const target = defs[name];
  if (!isJsonObject(target)) {
    throw new Error(`unresolvable schema ref ${ref}`);
  }
  const nextStack = new Set(stack);
  nextStack.add(name);
  const merged: RawNode = { ...(clone(target, nextStack) as RawNode) };
  for (const [key, child] of Object.entries(value)) {
    if (key === "$ref" || key === "$defs") continue;
    merged[key] = clone(child, stack);
  }
  return merged;
}

/** Recursively inlines every local `#/$defs/...` reference and drops `$defs`. */
export function flattenJsonSchema(root: RawNode): JsonNode {
  const defs = isJsonObject(root.$defs) ? root.$defs : {};
  const clone = (value: unknown, stack: ReadonlySet<string>): unknown => {
    if (Array.isArray(value)) return value.map((item) => clone(item, stack));
    if (!isJsonObject(value)) return value;
    const ref = value.$ref;
    if (typeof ref === "string" && ref.startsWith(LOCAL_REF_PREFIX)) {
      return resolveLocalRef(value, ref, defs, stack, clone);
    }
    const out: RawNode = {};
    for (const [key, child] of Object.entries(value)) {
      if (key === "$defs") continue;
      out[key] = clone(child, stack);
    }
    return out;
  };
  return clone(root, new Set()) as JsonNode;
}

/** Whether a turn contract allows the standalone `upscope` remainder inside `ending`. */
export function allowsStandaloneUpscope(
  contract: Pick<InvocationSchemaContract, "isTaskStep" | "extraFields">,
): boolean {
  return (
    contract.isTaskStep && contract.extraFields?.includes("upscope") === true
  );
}

/** Role facts for one turn, from its output kind or its legacy expectation. */
function offerProfile(offer?: OutcomeOffer) {
  const expectation = offer?.expectation as string | undefined;
  const legacyTask = expectation === "review" || expectation === "qa";
  if (offer?.output !== undefined || legacyTask) {
    const kind = outputKindForName(
      offer?.output ?? (expectation as "review" | "qa"),
    );
    return {
      gate: kind.gate,
      offersDismiss: kind.offersDismiss,
      review: kind.review,
      qa: kind.qa,
      architect: false,
    };
  }
  const architect = expectation === "architect";
  return {
    gate: architect ? ("decision" as const) : undefined,
    offersDismiss: false,
    review: false,
    qa: false,
    architect,
  };
}

/** Which of the turn-dependent outcome fields this turn is offered. */
function offeredFields(offer: OutcomeOffer) {
  const profile = offerProfile(offer);
  const gated = profile.gate;
  const extraFields = offer.extraFields ?? [];
  const extra = new Set(extraFields);
  return {
    // Legacy parse-only field; agents never write it.
    forward: false,
    verdict: gated === "verdict" || extra.has("verdict"),
    decision: gated === "decision" || extra.has("decision"),
    planCheck: offer.prompt === "tech-lead" || extra.has("planCheck"),
    executionReview: offer.prompt === "tech-lead-review",
    decisions:
      profile.architect ||
      offer.prompt === "architect" ||
      extra.has("decisions"),
    changeSummary: extra.has("changeSummary"),
    concernDismissals: extra.has("concernDismissals"),
    cicdConcern:
      extra.has("cicdConcern") ||
      (offer.taskKind === "development" && offer.output === "implement"),
  };
}

/** The concern entry one turn may write; without an offer, any concern. */
function offeredConcern(offer?: OutcomeOffer): z.ZodObject {
  let concern: z.ZodObject = concernSchema;
  if (offer && !offerProfile(offer).offersDismiss) {
    concern = concern.omit({ dismiss: true });
  }
  if (offer?.isTaskStep === false) {
    concern = concern.extend({
      kind: concernSchema.shape.kind.exclude(["upscope"]),
    });
  }
  return concern;
}

function narrowLastCall(
  shape: Record<string, z.core.$ZodType>,
  offer: OutcomeOffer | undefined,
): void {
  const profile = offer ? offerProfile(offer) : undefined;
  if (offer?.lastCall !== true) return;
  if (profile?.gate === "verdict" && "verdict" in shape) {
    shape.verdict = outcomeRoleFields.verdict
      .unwrap()
      .exclude(["changes"])
      .optional();
  }
  if (profile?.qa === true && "qa" in shape) {
    shape.qa = qaReportSchema
      .extend({
        verdict: qaReportSchema.shape.verdict.exclude(["changes"]),
      })
      .optional();
  }
}

/**
 * The outcome schema narrowed to what one turn is offered, or the unnarrowed
 * one without an offer. `sealed` makes strict every object the narrowing takes
 * a field from, so a parse names that field; the export leaves them as written.
 */
export function offeredOutcomeSchema(
  schema: z.ZodType<Outcome>,
  offer?: OutcomeOffer,
  sealed = false,
): z.ZodObject {
  // Every kernel outcome schema is an object over the shared fields.
  const object = schema as unknown as z.ZodObject;
  const seal = (target: z.ZodObject) => (sealed ? target.strict() : target);
  const shape: Record<string, z.core.$ZodType> = { ...object.shape };
  for (const [field, offered] of Object.entries(
    offer ? offeredFields(offer) : {},
  )) {
    if (!offered) delete shape[field];
  }
  if (offer?.isTaskStep === false) delete shape.ending;
  if (
    offerProfile(offer).gate === "verdict" &&
    offer?.lastCall === false &&
    "ending" in shape
  ) {
    shape.ending = nonLastReviewEndingSchema;
  }
  shape.concerns = z.array(seal(offeredConcern(offer))).default([]);
  if ("steerRoutes" in shape) {
    const route =
      offer?.epicsAttributable === false
        ? steerRouteEntrySchema.omit({ epics: true })
        : steerRouteEntrySchema;
    shape.steerRoutes = z.array(seal(route)).optional();
  }
  narrowLastCall(shape, offer);
  if (offerProfile(offer).architect && "decision" in shape) {
    shape.decision = outcomeRoleFields.decision.unwrap();
  }
  // Rebuilt from the shape because Zod refuses `omit` on a refined object; a
  // refinement is part of neither the export nor the narrowing.
  const narrowed = z.object(shape);
  if (sealed) return narrowed.strict();
  const { catchall } = object.def;
  return catchall ? narrowed.catchall(catchall) : narrowed;
}

/**
 * Every outcome schema under each combination of the turn facts that narrow an
 * enum, asked for every optional field so that each narrowed field is present.
 */
export function offeredOutcomeSchemaVariants(): z.ZodObject[] {
  const extraFields = Object.keys(outcomeRoleFields);
  const booleans = [true, false];
  return [
    OUTCOME_SCHEMAS.outcome,
    ...Object.values(NARROWED_OUTCOME_SCHEMAS),
  ].flatMap((schema) =>
    (["review", "qa"] as const).flatMap((output) =>
      booleans.flatMap((isTaskStep) =>
        booleans.map((lastCall) =>
          offeredOutcomeSchema(schema, {
            prompt: "",
            output,
            isTaskStep,
            lastCall,
            extraFields,
          }),
        ),
      ),
    ),
  );
}

function outcomeExtraFieldsForExample(
  contract: InvocationSchemaContract,
): readonly string[] {
  const offered = offeredFields(contract);
  const fields = new Set<string>(contract.extraFields);
  for (const field of ["changeSummary", "cicdConcern"] as const) {
    if (offered[field]) fields.add(field);
    else fields.delete(field);
  }
  return [...fields];
}

/** Serializes one flat JSON Schema object to deterministic YAML. */
export function renderInvocationSchemaYaml(schema: JsonNode): string {
  return stringifyYaml(schema, { lineWidth: 0 });
}

function buildEntry(
  kind: InvocationDeliverableKind,
  zodSchema: z.ZodType,
  family: FieldSchemaFamily,
  source: FieldDescriptionSource,
  example: unknown,
): InvocationSchemaEntry {
  const described = fieldDescribedJsonSchema(
    zodSchema,
    family,
    source,
    "input",
  );
  const withExample: JsonNode = {
    ...(flattenJsonSchema(described) as RawNode),
    examples: [example],
  } as JsonNode;
  return {
    kind,
    file: invocationSchemaFile(kind),
    schema: withExample,
    yaml: renderInvocationSchemaYaml(withExample),
  };
}

function buildOutcomeEntry(
  contract: InvocationSchemaContract,
  source: FieldDescriptionSource,
): InvocationSchemaEntry {
  const example = {
    ...outcomeExamples(
      contract.prompt,
      contract.output !== undefined
        ? outputKindForName(contract.output, contract.outcomeSchema)
        : (contract.expectation ?? "any"),
      contract.outcomeSchema,
      outcomeExtraFieldsForExample(contract),
    ).primary,
  };
  if (contract.isTaskStep === false) delete example.ending;
  return buildEntry(
    "outcome",
    offeredOutcomeSchema(contract.outcomeSchema, contract),
    "outcome",
    source,
    example,
  );
}

/**
 * Generates the per-invocation flat YAML schema entries for one turn's
 * structured deliverables. Every schema is flattened (no `$ref`/`$defs`),
 * carries field descriptions from `source`, is narrowed to the invocation
 * contract, and embeds a root `examples` entry.
 */
export function invocationSchemas(
  contract: InvocationSchemaContract,
  source: FieldDescriptionSource = defaultFieldDescriptions(),
): InvocationSchemaEntry[] {
  const deliverables =
    contract.deliverables ??
    deliverablesForStep(contract.step ?? contract.prompt, contract.prompt);
  const seen = new Set<InvocationDeliverableKind>();
  const entries: InvocationSchemaEntry[] = [];
  for (const kind of deliverables) {
    if (seen.has(kind)) continue;
    seen.add(kind);
    if (kind === "outcome") {
      entries.push(buildOutcomeEntry(contract, source));
    } else if (kind === "class") {
      entries.push(
        buildEntry(kind, classSchema, "class", source, CLASS_EXAMPLE),
      );
    } else if (kind === "task") {
      entries.push(
        buildEntry(
          kind,
          authoredTaskFrontmatterSchema(),
          "task",
          source,
          TASK_EXAMPLE,
        ),
      );
    } else if (kind === "hold") {
      entries.push(
        buildEntry(
          kind,
          // `closedSeq` is a legacy field agents never write.
          holdFileSchema.omit({ closedSeq: true }),
          "hold",
          source,
          HOLD_EXAMPLE,
        ),
      );
    } else {
      entries.push(
        buildEntry(kind, infraSchema, "infra", source, INFRA_EXAMPLE),
      );
    }
  }
  return entries;
}
