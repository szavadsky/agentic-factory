/**
 * Per-invocation flat JSON Schema rendered as YAML, narrowed to what one turn
 * actually accepts, described from the prompt field files, and carrying a
 * root `examples` entry whose evaluation is reported as a note when refused.
 */

import { stringify as stringifyYaml } from "yaml";
import type { z } from "zod";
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
} from "./invocation-schema-types.js";
import {
  evaluateFlatSchema,
  propertiesOf,
} from "./invocation-schema-validate.js";
import { isJsonObject } from "./json-schema.js";
import type { JsonNode } from "./json-schema-types.js";
import { holdFileSchema } from "./mailbox/steer.js";
import { expectationField } from "./outcome.js";
import { outcomeExamples } from "./outcome-example.js";
import { authoredTaskFrontmatterSchema } from "./prompt-schema.js";

export type {
  InvocationDeliverableKind,
  InvocationSchemaContract,
  InvocationSchemaEntry,
} from "./invocation-schema-types.js";
export { validateAgainstFlatSchema } from "./invocation-schema-validate.js";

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

function arrayItemNode(prop: unknown): RawNode | undefined {
  if (!isJsonObject(prop)) return undefined;
  return isJsonObject(prop.items) ? prop.items : undefined;
}

function pruneRequired(node: RawNode): void {
  const props = propertiesOf(node);
  if (!props || !Array.isArray(node.required)) return;
  const kept = node.required.filter(
    (key): key is string => typeof key === "string" && key in props,
  );
  if (kept.length > 0) node.required = kept;
  else delete node.required;
}

function ensureRequired(node: RawNode, key: string): void {
  const props = propertiesOf(node);
  if (!props || !(key in props)) return;
  const current = Array.isArray(node.required)
    ? node.required.filter(
        (entry): entry is string => typeof entry === "string",
      )
    : [];
  if (!current.includes(key)) current.push(key);
  node.required = current;
}

function deleteProperty(node: RawNode, key: string): void {
  const props = propertiesOf(node);
  if (!props || !(key in props)) return;
  delete props[key];
  pruneRequired(node);
}

function removeEnumValue(node: unknown, value: string): void {
  if (!isJsonObject(node) || !Array.isArray(node.enum)) return;
  const next = node.enum.filter((entry) => entry !== value);
  if (next.length > 0) node.enum = next;
}

/** Whether a turn contract allows the standalone `upscope: yes | no` field. */
export function allowsStandaloneUpscope(
  contract: Pick<InvocationSchemaContract, "isTaskStep" | "extraFields">,
): boolean {
  return (
    contract.isTaskStep && contract.extraFields?.includes("upscope") === true
  );
}

function wantsCicdConcern(contract: InvocationSchemaContract): boolean {
  return (
    Boolean(contract.extraFields?.includes("cicdConcern")) ||
    (contract.taskKind === "development" && contract.prompt === "implementer")
  );
}

function wantsChangeSummary(contract: InvocationSchemaContract): boolean {
  return (
    contract.requireChangeSummary === true ||
    Boolean(contract.extraFields?.includes("changeSummary"))
  );
}

function wantsVerdict(contract: InvocationSchemaContract): boolean {
  return (
    expectationField(contract.expectation) === "verdict" ||
    Boolean(contract.extraFields?.includes("verdict"))
  );
}

function wantsDecision(contract: InvocationSchemaContract): boolean {
  return (
    expectationField(contract.expectation) === "decision" ||
    Boolean(contract.extraFields?.includes("decision"))
  );
}

function wantsPlanCheck(contract: InvocationSchemaContract): boolean {
  return (
    contract.prompt === "plan-checker" ||
    Boolean(contract.extraFields?.includes("planCheck"))
  );
}

function wantsDecisions(contract: InvocationSchemaContract): boolean {
  return (
    contract.expectation === "architect" ||
    contract.prompt === "architect" ||
    Boolean(contract.extraFields?.includes("decisions"))
  );
}

function narrowConcernFields(
  props: RawNode,
  contract: InvocationSchemaContract,
): void {
  const concernItem = arrayItemNode(props.concerns);
  if (!concernItem) return;
  if (!contract.isTaskStep) {
    removeEnumValue(propertiesOf(concernItem)?.kind, "upscope");
  }
  if (contract.expectation !== "review") {
    deleteProperty(concernItem, "dismiss");
  }
}

function narrowLastCallVerdict(
  props: RawNode,
  contract: InvocationSchemaContract,
): void {
  if (contract.lastCall !== true) return;
  if (contract.expectation === "review") {
    removeEnumValue(props.verdict, "changes");
  } else if (contract.expectation === "qa" && isJsonObject(props.qa)) {
    removeEnumValue(propertiesOf(props.qa)?.verdict, "changes");
  }
}

function narrowSteerRoutes(
  props: RawNode,
  contract: InvocationSchemaContract,
): void {
  if (contract.epicsAttributable !== false) return;
  const item = arrayItemNode(props.steerRoutes);
  if (item) deleteProperty(item, "epics");
}

/** Narrows an outcome JSON Schema node in place to the invocation contract. */
function narrowOutcomeSchema(
  root: RawNode,
  contract: InvocationSchemaContract,
): RawNode {
  const props = propertiesOf(root);
  if (!props) return root;
  // Legacy parse-only field; agents never write it.
  deleteProperty(root, "forward");
  if (!contract.isTaskStep) removeEnumValue(props.status, "upscope");
  narrowConcernFields(props, contract);
  if (!allowsStandaloneUpscope(contract)) deleteProperty(root, "upscope");
  narrowLastCallVerdict(props, contract);
  if (contract.expectation === "architect") ensureRequired(root, "decision");
  if (!wantsVerdict(contract)) deleteProperty(root, "verdict");
  if (!wantsDecision(contract)) deleteProperty(root, "decision");
  if (!wantsPlanCheck(contract)) deleteProperty(root, "planCheck");
  if (!wantsDecisions(contract)) deleteProperty(root, "decisions");
  if (!wantsChangeSummary(contract)) deleteProperty(root, "changeSummary");
  if (!wantsCicdConcern(contract)) deleteProperty(root, "cicdConcern");
  narrowSteerRoutes(props, contract);
  pruneRequired(root);
  return root;
}

function narrowHoldSchema(root: RawNode): RawNode {
  // Legacy field ignored by agents.
  deleteProperty(root, "closedSeq");
  return root;
}

function outcomeExtraFieldsForExample(
  contract: InvocationSchemaContract,
): readonly string[] {
  const fields = new Set<string>(contract.extraFields ?? []);
  if (!allowsStandaloneUpscope(contract)) fields.delete("upscope");
  if (wantsChangeSummary(contract)) fields.add("changeSummary");
  else fields.delete("changeSummary");
  if (wantsCicdConcern(contract)) fields.add("cicdConcern");
  else fields.delete("cicdConcern");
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
  narrow?: (node: RawNode) => RawNode,
): InvocationSchemaEntry {
  const described = fieldDescribedJsonSchema(
    zodSchema,
    family,
    source,
    "input",
  );
  const flat = flattenJsonSchema(described) as RawNode;
  // `narrow` edits in place; the advisory check needs the unnarrowed one too.
  const base = narrow ? (structuredClone(flat) as JsonNode) : undefined;
  const narrowed = narrow ? narrow(flat) : flat;
  const evaluation = evaluateFlatSchema(example, narrowed as JsonNode);
  const notes =
    evaluation.fault !== undefined
      ? [
          `invocation schema: "${kind}" example evaluation failed: ${evaluation.fault}`,
        ]
      : evaluation.findings.length > 0
        ? [
            `invocation schema: "${kind}" rejected its own example: ${evaluation.findings.join("; ")}`,
          ]
        : [];
  const withExample: JsonNode = {
    ...narrowed,
    examples: [example],
  } as JsonNode;
  return {
    kind,
    file: invocationSchemaFile(kind),
    schema: withExample,
    yaml: renderInvocationSchemaYaml(withExample),
    ...(base ? { narrowing: { base, narrowed: narrowed as JsonNode } } : {}),
    ...(notes.length > 0 ? { notes } : {}),
  };
}

/**
 * Generates the per-invocation flat YAML schema entries for one turn's
 * structured deliverables. Every schema is flattened (no `$ref`/`$defs`),
 * carries field descriptions from `source`, is narrowed to the invocation
 * contract, and embeds a root `examples` entry whose refusal or evaluator
 * fault is returned as a note.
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
      const example = outcomeExamples(
        contract.prompt,
        contract.expectation,
        contract.outcomeSchema,
        outcomeExtraFieldsForExample(contract),
      ).primary;
      entries.push(
        buildEntry(
          kind,
          contract.outcomeSchema,
          "outcome",
          source,
          example,
          (node) => narrowOutcomeSchema(node, contract),
        ),
      );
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
          holdFileSchema,
          "hold",
          source,
          HOLD_EXAMPLE,
          narrowHoldSchema,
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
