/** Shared schema inspection helpers for invocation-schema tests. */

export type SchemaObj = Record<string, unknown>;

export function props(node: unknown): Record<string, SchemaObj> {
  if (!node || typeof node !== "object") return {};
  const p = (node as SchemaObj).properties;
  return p && typeof p === "object" ? (p as Record<string, SchemaObj>) : {};
}

export function containsRefOrDefs(node: unknown): boolean {
  if (Array.isArray(node)) return node.some(containsRefOrDefs);
  if (!node || typeof node !== "object") return false;
  for (const [key, value] of Object.entries(node as SchemaObj)) {
    if (key === "$ref" || key === "$defs") return true;
    if (containsRefOrDefs(value)) return true;
  }
  return false;
}

/** Property paths whose schema node lacks a non-empty description. */
export function missingDescriptions(node: unknown, prefix = ""): string[] {
  const missing: string[] = [];
  for (const [name, child] of Object.entries(props(node))) {
    const childPath = prefix ? `${prefix}.${name}` : name;
    if (typeof child.description !== "string" || !child.description.trim())
      missing.push(childPath);
    missing.push(...missingDescriptions(child, childPath));
  }
  if (!node || typeof node !== "object") return missing;
  const { items, anyOf, oneOf, allOf } = node as SchemaObj;
  if (items) missing.push(...missingDescriptions(items, prefix));
  for (const branches of [anyOf, oneOf, allOf]) {
    if (!Array.isArray(branches)) continue;
    for (const branch of branches)
      missing.push(...missingDescriptions(branch, prefix));
  }
  return missing;
}

export function itemsOf(node: unknown): SchemaObj | undefined {
  return (node as SchemaObj | undefined)?.items as SchemaObj | undefined;
}

/** What one object node of a JSON Schema lets a writer put in it. */
export function offerOf(node: SchemaObj | undefined) {
  const fields = Object.entries(props(node));
  return {
    fields: fields.map(([name]) => name),
    enums: Object.fromEntries(
      fields.flatMap(([name, field]) =>
        Array.isArray(field.enum) ? [[name, field.enum as unknown[]]] : [],
      ),
    ),
    required: [...((node?.required as string[] | undefined) ?? [])].sort(),
    additionalProperties: node?.additionalProperties,
  };
}

/**
 * The offer of `base` once narrowed: the `removed` fields gone, each field's
 * `withheld` enum value gone, and the `added` fields required.
 */
export function narrowedOffer(
  base: SchemaObj | undefined,
  removed: readonly string[],
  withheld: Readonly<Record<string, string | undefined>> = {},
  added: readonly string[] = [],
): ReturnType<typeof offerOf> {
  const { fields, enums, required, additionalProperties } = offerOf(base);
  const kept = (name: string): boolean => !removed.includes(name);
  return {
    fields: fields.filter(kept),
    enums: Object.fromEntries(
      Object.entries(enums)
        .filter(([name]) => kept(name))
        .map(([name, values]) => [
          name,
          values.filter((value) => value !== withheld[name]),
        ]),
    ),
    required: [...required.filter(kept), ...added].sort(),
    additionalProperties,
  };
}

export type Removed = readonly string[];

const ASK_ONLY_REMOVED = ["forward", "concernDismissals"] as const;
export const IMPLEMENT_REMOVED = [
  "forward",
  "changeSummary",
  "cicdConcern",
  "concernDismissals",
];
const REVIEW_REMOVED = ["forward", "changeSummary", "concernDismissals"];
export type OfferSpec =
  "any" | "architect" | "implement" | "review" | "adjudication" | "qa";
export const SHIPPED: readonly [string, string, OfferSpec, Removed][] = [
  ["general", "general", "any", ASK_ONLY_REMOVED],
  ["implement", "implementer", "implement", IMPLEMENT_REMOVED],
  ["review", "reviewer", "review", REVIEW_REMOVED],
  ["adjudication", "adjudicator", "adjudication", REVIEW_REMOVED],
  ["qa", "qa", "qa", ASK_ONLY_REMOVED],
  ["architect", "architect", "architect", ASK_ONLY_REMOVED],
  ["pm", "pm", "any", ASK_ONLY_REMOVED],
  ["tech-lead", "tech-lead", "any", [...ASK_ONLY_REMOVED, "executionReview"]],
  ["tech-lead", "tech-lead-review", "any", [...ASK_ONLY_REMOVED, "planCheck"]],
  ["plan-review", "review-architect", "any", ASK_ONLY_REMOVED],
  ["packprep", "pack-preparer", "any", ASK_ONLY_REMOVED],
  ["planreturn", "architect-review-return", "any", ASK_ONLY_REMOVED],
];
