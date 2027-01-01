import { z } from "zod";
import { oneLine } from "../core/text.js";
import { MILESTONE_FIELDS } from "./plan-file.js";
import {
  defaultFieldDescriptions,
  fieldDescribedJsonSchema,
} from "./field-descriptions.js";
import type { FieldDescriptionSource } from "./field-descriptions-types.js";
import { type JsonNode, resolveNode } from "./json-schema.js";
import { taskFrontmatterSchema } from "./tasks.js";
import type { TaskTypeDefinition, TaskTypeGroup } from "./types.js";

/**
 * Prompt variables rendered from kernel schemas and config, supplied as
 * renderer defaults so turn code never passes them. Schemas render through
 * `z.toJSONSchema` — the same zod schemas the validators use, so a field the
 * skeleton drops is a renderer bug the tests catch, never prompt drift.
 */

function scalarFallback(type: string | undefined): string {
  if (type === "integer" || type === "number") return "0";
  if (type === "boolean") return "true | false";
  return "...";
}

function inlineUnion(node: JsonNode, defs: Record<string, JsonNode>): string {
  return (node.anyOf ?? [])
    .map((branch) => inlineSchema(branch, defs))
    .join(" | ");
}

function inlineArray(node: JsonNode, defs: Record<string, JsonNode>): string {
  const item = resolveNode(node.items!, defs);
  if (item.type === "object" && item.properties) {
    return `[${inlineSchema(item, defs)}]`;
  }
  if (item.enum) return `[${item.enum.map(String).join(" | ")}]`;
  return item.description ? `[${oneLine(item.description)}]` : "[]";
}

function inlineObject(node: JsonNode, defs: Record<string, JsonNode>): string {
  const required = new Set(node.required ?? []);
  const parts = Object.entries(node.properties ?? {}).map(([key, value]) => {
    const sub = resolveNode(value, defs);
    const name = required.has(key) ? key : `${key}?`;
    return sub.type === "array" && sub.items
      ? `${name}: ${inlineSchema(sub, defs)}`
      : name;
  });
  return `{${parts.join(", ")}}`;
}

/** One schema node rendered inline: enum, union, array, object or scalar. */
function inlineSchema(raw: JsonNode, defs: Record<string, JsonNode>): string {
  const node = resolveNode(raw, defs);
  if (node.enum) return node.enum.map(String).join(" | ");
  if (node.anyOf) return inlineUnion(node, defs);
  if (node.type === "array" && node.items) return inlineArray(node, defs);
  if (node.type === "object" && node.properties) {
    return inlineObject(node, defs);
  }
  return node.description
    ? oneLine(node.description)
    : scalarFallback(node.type);
}

function unionEnumNotes(
  node: JsonNode,
  path: string,
  defs: Record<string, JsonNode>,
): string[] {
  const parts: string[] = [];
  const nested: string[] = [];
  for (const branch of node.anyOf ?? []) {
    const sub = resolveNode(branch, defs);
    if (sub.enum) parts.push(sub.enum.map(String).join(" | "));
    else if (sub.type === "object" && sub.properties) {
      parts.push(`{${Object.keys(sub.properties).join(", ")}}`);
    } else nested.push(...enumNotes(sub, path, defs));
  }
  if (parts.length > 0) {
    nested.unshift(path ? `${path}: ${parts.join(" | ")}` : parts.join(" | "));
  }
  return nested;
}

function objectEnumNotes(
  node: JsonNode,
  path: string,
  defs: Record<string, JsonNode>,
): string[] {
  const notes: string[] = [];
  for (const [key, value] of Object.entries(node.properties ?? {})) {
    const sub = resolveNode(value, defs);
    const at = path ? `${path}.${key}` : key;
    if (sub.enum) notes.push(`${at}: ${sub.enum.map(String).join(" | ")}`);
    else notes.push(...enumNotes(sub, at, defs));
  }
  return notes;
}

/** Nested enum values, collected as `path: a | b` notes for the line comment. */
function enumNotes(
  raw: JsonNode,
  path: string,
  defs: Record<string, JsonNode>,
): string[] {
  const node = resolveNode(raw, defs);
  if (node.anyOf) return unionEnumNotes(node, path, defs);
  if (node.type === "array" && node.items) {
    return enumNotes(node.items, path, defs);
  }
  if (node.type === "object" && node.properties) {
    return objectEnumNotes(node, path, defs);
  }
  return [];
}

/** One top-level field's skeleton line, with its optional/enum comments. */
function skeletonLine(
  key: string,
  value: JsonNode,
  required: ReadonlySet<string>,
  defs: Record<string, JsonNode>,
): string {
  const node = resolveNode(value, defs);
  const comments: string[] = [];
  if (!required.has(key)) comments.push("optional");
  let rendered: string;
  if (node.enum) {
    rendered = node.enum.map(String).join(" | ");
    if (node.description) comments.push(oneLine(node.description));
  } else if (node.type === "array" || node.type === "object") {
    rendered = inlineSchema(node, defs);
    if (node.description) comments.push(oneLine(node.description));
  } else {
    rendered = node.description
      ? oneLine(node.description)
      : scalarFallback(node.type);
  }
  comments.push(...enumNotes(node, "", defs));
  return comments.length > 0
    ? `${key}: ${rendered}  # ${comments.join("; ")}`
    : `${key}: ${rendered}`;
}

/** Render a skeleton from an already-converted JSON schema root. */
function skeletonFromRoot(
  root: JsonNode & { $defs?: Record<string, JsonNode> },
  keep?: readonly string[],
): string {
  if (root.type !== "object" || !root.properties) {
    throw new Error("schema skeleton needs a top-level object schema");
  }
  const defs = root.$defs ?? {};
  const required = new Set(root.required ?? []);
  return Object.entries(root.properties)
    .filter(([key]) => keep === undefined || keep.includes(key))
    .map(([key, value]) => skeletonLine(key, value, required, defs))
    .join("\n");
}

/**
 * One renderer from a kernel object schema to the YAML skeleton prompts show:
 * one `key: value` line per field in declaration order, enums joined with
 * `|`, nested objects inlined as `{keys}` / `[{keys}]`, and a `#` comment
 * with the optional marker, the field description, and nested enum values.
 * A `keep` list narrows the rendering to those top-level fields, in schema
 * order.
 */
export function renderSkeleton(
  schema: z.ZodType,
  keep?: readonly string[],
): string {
  const root = z.toJSONSchema(schema) as unknown as JsonNode & {
    $defs?: Record<string, JsonNode>;
  };
  return skeletonFromRoot(root, keep);
}

/**
 * The task frontmatter schema agents author: `type` is required and owns
 * flow/kind, so legacy `kind` and `flow` are omitted. Shared between the
 * prompt skeleton and the per-invocation `task.schema.yaml`.
 */
export function authoredTaskFrontmatterSchema() {
  return taskFrontmatterSchema
    .omit({
      kind: true,
      flow: true,
    })
    .extend({ type: z.string().min(1) });
}

/**
 * The `task_frontmatter` prompt variable: the fenced frontmatter skeleton. A
 * type is required and owns flow/kind, so the legacy fields stay out of the
 * skeleton even though the parser still reads them from old files. Computed
 * lazily so a circular import from `tasks.ts` never hits `taskFrontmatterSchema`
 * before initialization.
 */
export function taskFrontmatterVar(
  source: FieldDescriptionSource = defaultFieldDescriptions(),
): string {
  const root = fieldDescribedJsonSchema(
    authoredTaskFrontmatterSchema(),
    "task",
    source,
    "output",
  );
  return `\`\`\`yaml\n${skeletonFromRoot(root)}\n\`\`\``;
}

/** Delivery summary for a type, derived from its promote/nogit/kind settings. */
function deliveryFor(definition: TaskTypeDefinition): string {
  if (definition.promote)
    return "operator barrier: never runs its flow; never merges";
  if (definition.nogit) {
    if (definition.kind === "spike") {
      return "may finish with no commit; never merges";
    }
    if (definition.kind === "development") {
      return "may finish with no commit; merges when it changes the tree";
    }
  }
  return "";
}

/**
 * The `task_types` prompt variable: one block per group in config order, the
 * group's when-to-issue line first, then each of its types in config order with
 * the flow, kind, output schema, flags and use-when it supplies, plus a
 * delivery line derived from each type's promote/nogit/kind settings.
 */
export function taskTypesVar(
  taskTypes: Record<string, TaskTypeDefinition> | undefined,
  groups: Record<string, TaskTypeGroup> | undefined,
): string {
  const entries = Object.entries(taskTypes ?? {}).filter(
    ([, definition]) => !definition.reserved,
  );
  if (entries.length === 0) return "none";
  const known = groups ?? {};
  for (const [name, definition] of entries) {
    if (!(definition.group in known)) {
      throw new Error(
        `task type "${name}" names group "${definition.group}", which is not declared in taskTypeGroups`,
      );
    }
  }
  return Object.entries(known)
    .map(([group, { useWhen }]) => {
      const lines = entries
        .filter(([, definition]) => definition.group === group)
        .map(([name, definition]) => {
          const delivery = deliveryFor(definition);
          return `- ${name} (flow: ${definition.flow}, kind: ${definition.kind}, schema: ${definition.schema}${definition.nogit ? ", nogit: true" : ""}${definition.promote ? ", promote: true" : ""}${delivery ? ` — ${delivery}` : ""}, use when: ${definition.useWhen})`;
        });
      return [`${group} — issue when: ${useWhen}`, ...lines].join("\n");
    })
    .join("\n\n");
}

/**
 * The `tiers` prompt variable: run-config alias names in config order. `default`
 * is kernel vocabulary for "no tier override", named literally by the prompts.
 */
export function tierNamesVar(
  aliases: Record<string, unknown> | undefined,
): string {
  const names = Object.keys(aliases ?? {});
  return names.length > 0 ? names.join(", ") : "none";
}

/** The `milestone_fields` prompt variable: the kernel's milestone line keys. */
export function milestoneFieldsVar(): string {
  return MILESTONE_FIELDS.map((field) => `\`${field}:\``).join(", ");
}
