/** Field descriptions for the kernel's demarcation schemas. */

import path from "node:path";
import { z } from "zod";
import { packageRoot } from "../core/package-root.js";
import type {
  FieldDescriptionSource,
  FieldFileEntry,
  FieldSchemaFamily,
  NarrowedFieldOffer,
} from "./field-descriptions-types.js";
import { classSchema } from "./flow-types.js";
import { infraSchema } from "./infra.js";
import { isJsonObject } from "./json-schema.js";
import { holdFileSchema } from "./mailbox/steer.js";
import {
  NARROWED_OUTCOME_SCHEMAS,
  OUTCOME_SCHEMAS,
} from "./outcome-schemas.js";
import { loadPromptLibrary } from "./prompts-library.js";
import type { PromptLibrary } from "./prompts-types.js";
import { taskFrontmatterSchema } from "./tasks.js";
import { gateAdjudicationSchema } from "./types/gate-adjudication.js";

type JsonNode = Record<string, unknown>;

/**
 * The kernel schema families whose field prose lives in prompt include files,
 * one `prompts/include/fields/{family}/{dotted.path}.md` per field. Role
 * variants of the outcome hierarchy share one `outcome` folder.
 */
export const FIELD_SCHEMA_FAMILIES = {
  get task() {
    return [taskFrontmatterSchema];
  },
  get outcome() {
    return [
      ...new Set([
        ...Object.values(OUTCOME_SCHEMAS),
        ...Object.values(NARROWED_OUTCOME_SCHEMAS),
      ]),
    ];
  },
  get hold() {
    return [holdFileSchema];
  },
  get class() {
    return [classSchema];
  },
  get infra() {
    return [infraSchema];
  },
  get "gate-adjudication"() {
    return [gateAdjudicationSchema];
  },
} as const satisfies Record<string, readonly z.ZodType[]>;

function unionBranches(node: JsonNode): JsonNode[] {
  const branches: JsonNode[] = [];
  for (const key of ["anyOf", "oneOf", "allOf"]) {
    const list = node[key];
    if (!Array.isArray(list)) continue;
    for (const branch of list) if (isJsonObject(branch)) branches.push(branch);
  }
  return branches;
}

function toJsonSchema(schema: z.ZodType, io: "input" | "output"): JsonNode {
  const raw =
    io === "input"
      ? z.toJSONSchema(schema, { io: "input" })
      : z.toJSONSchema(schema);
  return raw as unknown as JsonNode;
}

/** A node's shape without prose or the root's `$schema`, for nested-family matching. */
function structureSignature(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(structureSignature).join(",")}]`;
  }
  if (isJsonObject(value)) {
    const entries = Object.entries(value)
      .filter(([key]) => key !== "description" && key !== "$schema")
      .sort(([a], [b]) => a.localeCompare(b));
    return `{${entries
      .map(
        ([key, child]) => `${JSON.stringify(key)}:${structureSignature(child)}`,
      )
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

/** The string values a field's own node accepts, through unions and list items. */
function enumValuesOf(node: JsonNode): string[] {
  const own: unknown[] = Array.isArray(node.enum) ? node.enum : [node.const];
  const nested = unionBranches(node);
  if (isJsonObject(node.items)) nested.push(node.items);
  return [
    ...own.filter((value) => typeof value === "string"),
    ...nested.flatMap(enumValuesOf),
  ];
}

interface FamilyIndex {
  /** Dotted field paths by family, sorted. */
  fields: ReadonlyMap<FieldSchemaFamily, readonly string[]>;
  /** Every value an enum field declares, by `{family}/{field}`. */
  values: ReadonlyMap<string, ReadonlySet<string>>;
  /** Structure signature of each family root schema, mapped to its family. */
  roots: ReadonlyMap<string, FieldSchemaFamily>;
}

let familyIndexCache: FamilyIndex | undefined;

function familyIndex(): FamilyIndex {
  if (familyIndexCache !== undefined) return familyIndexCache;
  const entries = Object.entries(FIELD_SCHEMA_FAMILIES) as [
    FieldSchemaFamily,
    readonly z.ZodType[],
  ][];
  const roots = new Map<string, FieldSchemaFamily>();
  const rawBySchema = new Map<z.ZodType, JsonNode>();
  for (const [family, schemas] of entries) {
    for (const schema of schemas) {
      const raw = toJsonSchema(schema, "input");
      rawBySchema.set(schema, raw);
      const signature = structureSignature(raw);
      if (!roots.has(signature)) roots.set(signature, family);
    }
  }
  const fields = new Map<FieldSchemaFamily, Set<string>>(
    entries.map(([family]) => [family, new Set<string>()]),
  );
  const values = new Map<string, Set<string>>();
  for (const [family, schemas] of entries) {
    for (const schema of schemas) {
      const raw = rawBySchema.get(schema);
      if (raw !== undefined)
        walkFields(raw, family, "", roots, (owner, field, child) => {
          fields.get(owner)?.add(field);
          const declared = enumValuesOf(child);
          if (declared.length === 0) return;
          const key = `${owner}/${field}`;
          values.set(key, new Set([...(values.get(key) ?? []), ...declared]));
        });
    }
  }
  familyIndexCache = {
    fields: new Map(
      [...fields.entries()].map(([family, set]) => [family, [...set].sort()]),
    ),
    values,
    roots,
  };
  return familyIndexCache;
}

/** The family whose root schema a nested node structurally matches, if any. */
function nestedFamilyOf(
  node: JsonNode,
  current: FieldSchemaFamily,
  roots: ReadonlyMap<string, FieldSchemaFamily>,
): FieldSchemaFamily | undefined {
  if (node.type !== "object" && node.properties === undefined) return undefined;
  const family = roots.get(structureSignature(node));
  return family !== undefined && family !== current ? family : undefined;
}

function joinField(prefix: string, key: string): string {
  return prefix ? `${prefix}.${key}` : key;
}

/** A field's prose; undefined when its file is missing, empty or fails to render. */
function descriptionOf(
  source: FieldDescriptionSource,
  family: FieldSchemaFamily,
  field: string,
  offered?: readonly string[],
): string | undefined {
  try {
    return source.render(family, field, offered)?.trim() || undefined;
  } catch {
    // The field ships without its description: preflight warns with the
    // file's name and each turn record lists it.
    return undefined;
  }
}

function addFieldDescription(
  child: JsonNode,
  owner: FieldSchemaFamily,
  field: string,
  source: FieldDescriptionSource,
): void {
  const description = descriptionOf(source, owner, field, enumValuesOf(child));
  if (description !== undefined) child.description = description;
}

type FieldVisitor = (
  owner: FieldSchemaFamily,
  field: string,
  child: JsonNode,
) => void;

function walkFields(
  node: JsonNode,
  owner: FieldSchemaFamily,
  prefix: string,
  roots: ReadonlyMap<string, FieldSchemaFamily>,
  visit: FieldVisitor,
): void {
  const properties = isJsonObject(node.properties)
    ? node.properties
    : undefined;
  if (properties !== undefined) {
    for (const [key, child] of Object.entries(properties)) {
      if (!isJsonObject(child)) continue;
      const field = joinField(prefix, key);
      visit(owner, field, child);
      walkChild(child, owner, field, roots, visit);
    }
  }
  for (const branch of unionBranches(node)) {
    walkChild(branch, owner, prefix, roots, visit);
  }
  if (isJsonObject(node.items))
    walkChild(node.items, owner, prefix, roots, visit);
}

function walkChild(
  node: JsonNode,
  owner: FieldSchemaFamily,
  prefix: string,
  roots: ReadonlyMap<string, FieldSchemaFamily>,
  visit: FieldVisitor,
): void {
  const nested = nestedFamilyOf(node, owner, roots);
  if (nested !== undefined) walkFields(node, nested, "", roots, visit);
  else walkFields(node, owner, prefix, roots, visit);
}

/**
 * Attaches each field's rendered description from `source` to its JSON Schema
 * property node, switching families for a nested node that is another
 * family's root schema (for example gate adjudication inside an outcome).
 * Mutates and returns `node`; a field without a usable field file gets no description.
 */
function attachFieldDescriptions(
  node: JsonNode,
  family: FieldSchemaFamily,
  source: FieldDescriptionSource,
): JsonNode {
  const { roots } = familyIndex();
  walkFields(node, family, "", roots, (owner, field, child) =>
    addFieldDescription(child, owner, field, source),
  );
  return node;
}

/** Converts a demarcation Zod schema to JSON Schema with field descriptions. */
export function fieldDescribedJsonSchema(
  schema: z.ZodType,
  family: FieldSchemaFamily,
  source: FieldDescriptionSource = defaultFieldDescriptions(),
  io: "input" | "output" = "input",
): JsonNode {
  return attachFieldDescriptions(toJsonSchema(schema, io), family, source);
}

/** The enum fields of `schema` that refuse a value their family declares. */
export function narrowedFieldOffers(
  schema: z.ZodType,
  family: FieldSchemaFamily,
): NarrowedFieldOffer[] {
  const { roots, values } = familyIndex();
  const offers: NarrowedFieldOffer[] = [];
  walkFields(
    toJsonSchema(schema, "input"),
    family,
    "",
    roots,
    (owner, field, child) => {
      const offered = enumValuesOf(child);
      const refused = [...(values.get(`${owner}/${field}`) ?? [])].filter(
        (value) => !offered.includes(value),
      );
      if (refused.length > 0) {
        offers.push({ family: owner, field, offered, refused });
      }
    },
  );
  return offers;
}

function fieldEntriesOf(identities: readonly string[]): FieldFileEntry[] {
  const prefix = "include/fields/";
  const entries: FieldFileEntry[] = [];
  for (const identity of identities) {
    if (!identity.startsWith(prefix)) continue;
    const rest = identity.slice(prefix.length);
    const slash = rest.indexOf("/");
    const family = slash < 0 ? "" : rest.slice(0, slash);
    const field = slash < 0 ? rest : rest.slice(slash + 1);
    entries.push({ family, field, file: `${identity}.md` });
  }
  return entries.sort((a, b) => a.file.localeCompare(b.file));
}

/**
 * Renders a field file on the shipped-fallback path, returning its prose only
 * when usable (defined and not whitespace-only).
 */
function renderUsable(render: () => string | undefined): string | undefined {
  try {
    const rendered = render();
    return rendered?.trim() ? rendered : undefined;
  } catch {
    // Only the shipped-fallback path swallows render errors here; reporting
    // paths read the raw source (`allowShippedFallback: false`) and still
    // surface broken field files.
    return undefined;
  }
}

/**
 * Field descriptions rendered through an existing prompt library's layers.
 * When the library does not supply a field file — or a supplied field file
 * is empty (whitespace-only) or fails to render — the field is rendered from
 * the shipped default descriptions unless `allowShippedFallback` is false:
 * field prose is kernel-shipped, so overlay/fixture libraries that only
 * customize tops must not break schema building. Reporting of unusable field
 * files uses the raw source (`allowShippedFallback: false`), so broken or
 * empty files stay reported even though schemas fall back to the shipped
 * prose here.
 */
export function fieldDescriptionsFromLibrary(
  library: PromptLibrary,
  options?: { allowShippedFallback?: boolean },
): FieldDescriptionSource {
  const allowShippedFallback = options?.allowShippedFallback ?? true;
  let cachedEntries: FieldFileEntry[] | undefined;
  let present: Set<string> | undefined;
  const getEntries = (): FieldFileEntry[] => {
    if (cachedEntries !== undefined) return cachedEntries;
    const identities = library.identities?.();
    if (identities === undefined) {
      throw new Error("prompt library does not enumerate its fragments");
    }
    cachedEntries = fieldEntriesOf(identities);
    present = new Set(
      cachedEntries.map((entry) => `${entry.family}/${entry.field}`),
    );
    return cachedEntries;
  };
  const cache = new Map<string, string | undefined>();
  return {
    entries: () => getEntries(),
    render(family, field, offered = []) {
      const id = `${family}/${field}`;
      const key = `${id}\0${offered.join()}`;
      const cached = cache.get(key);
      if (cached !== undefined || cache.has(key)) return cached;
      const identity = `include/fields/${family}/${field}`;
      let rendered: string | undefined;
      let isPresent: boolean;
      if (library.has !== undefined) {
        isPresent = library.has(identity);
      } else {
        getEntries();
        isPresent = present?.has(id) ?? false;
      }
      if (allowShippedFallback) {
        if (isPresent) {
          rendered = renderUsable(() => library.render(identity, { offered }));
        }
        if (rendered === undefined) {
          rendered = renderUsable(() =>
            defaultFieldDescriptions().render(family, field, offered),
          );
        }
      } else if (isPresent) {
        rendered = library.render(identity, { offered });
      }
      cache.set(key, rendered);
      return rendered;
    },
  };
}

/** Field descriptions from a prompts directory, rendered through LiquidJS. */
export function fieldDescriptionsFromDir(
  promptsDir: string,
): FieldDescriptionSource {
  return fieldDescriptionsFromLibrary(
    loadPromptLibrary({ builtinDir: promptsDir }),
    { allowShippedFallback: false },
  );
}

let defaultSource: FieldDescriptionSource | undefined;

/** The shipped field description files, the default for schema exports. */
export function defaultFieldDescriptions(): FieldDescriptionSource {
  defaultSource ??= fieldDescriptionsFromDir(path.join(packageRoot, "prompts"));
  return defaultSource;
}

const undescribedByLibrary = new WeakMap<PromptLibrary, readonly string[]>();

/**
 * The field files `library` cannot describe a schema field from, ignoring
 * shipped fallback.
 */
export function undescribedFieldFiles(
  library: PromptLibrary,
): readonly string[] {
  let files = undescribedByLibrary.get(library);
  if (files === undefined) {
    const source = fieldDescriptionsFromLibrary(library, {
      allowShippedFallback: false,
    });
    files = [...familyIndex().fields].flatMap(([family, fields]) =>
      fields
        .filter((field) => descriptionOf(source, family, field) === undefined)
        .map((field) => `include/fields/${family}/${field}.md`),
    );
    undescribedByLibrary.set(library, files);
  }
  return files;
}

/**
 * The bijection problems between schema fields and field files: one file per
 * field of every family, no file naming no field, and each renders non-empty.
 */
export function fieldBijectionProblems(
  source: FieldDescriptionSource,
): string[] {
  const { fields } = familyIndex();
  const entries = source.entries();
  const present = new Map(
    entries.map((entry) => [`${entry.family}/${entry.field}`, entry]),
  );
  const problems: string[] = [];
  for (const family of Object.keys(
    FIELD_SCHEMA_FAMILIES,
  ) as FieldSchemaFamily[]) {
    for (const field of fields.get(family) ?? []) {
      const entry = present.get(`${family}/${field}`);
      if (entry === undefined) {
        problems.push(
          `field bijection: missing field file include/fields/${family}/${field}.md`,
        );
        continue;
      }
      try {
        const rendered = source.render(family, field);
        if (rendered === undefined || rendered.trim() === "") {
          problems.push(`field bijection: empty field file ${entry.file}`);
        }
      } catch (error) {
        problems.push(
          `field bijection: ${entry.file}: ${(error as Error).message}`,
        );
      }
    }
  }
  for (const entry of entries) {
    const known = fields.get(entry.family as FieldSchemaFamily);
    if (known !== undefined && known.includes(entry.field)) continue;
    problems.push(`field bijection: orphan field file ${entry.file}`);
  }
  return problems;
}
