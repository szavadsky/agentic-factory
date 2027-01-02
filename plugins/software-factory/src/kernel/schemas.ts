import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { isJsonObject } from "../core/json.js";
import {
  processOverrideSchema,
  repoConfigSchema,
  runConfigSchema,
} from "./config.js";
import {
  defaultFieldDescriptions,
  fieldDescribedJsonSchema,
} from "./field-descriptions.js";
import type {
  FieldDescriptionSource,
  FieldSchemaFamily,
} from "./field-descriptions-types.js";
import { classSchema } from "./flow-context.js";
import { infraSchema } from "./infra.js";
import { holdFileSchema } from "./mailbox.js";
import { NARROWED_OUTCOME_SCHEMAS } from "./outcome-schemas.js";
import { pinGateSchema } from "./preflight/pin.js";
import { qaOutcomeSchema } from "./qa.js";
import { stepRecordSchema } from "./record-schema.js";
import { statusSchema } from "./status-schema.js";
import { taskFrontmatterSchema } from "./tasks.js";
import { outcomeSchema } from "./types.js";

/** A JSON Schema node, as `z.toJSONSchema` emits it. */
type JsonNode = Record<string, unknown>;

/**
 * The schema an editor validates an authored file against. Input mode: a
 * defaulted field stays optional, and extras the parser still accepts are not
 * forbidden, so the editor never rejects a file the gate passes.
 */
function inputSchema(schema: z.ZodType): JsonNode {
  return z.toJSONSchema(schema, { io: "input" }) as JsonNode;
}

/** The same node, also accepting `null`: the value a run layer deletes with. */
function deletable(node: JsonNode): JsonNode {
  return { anyOf: [node, { type: "null" }] };
}

/**
 * One run layer: every declared property optional, and nullable because the
 * loader's `deepMerge` removes a key whose overlay value is `null`. Records
 * merge entry by entry, so their values are layers too; arrays replace
 * wholesale, so the items inside one stay complete.
 */
function authoredLayer(node: JsonNode): JsonNode {
  const layer: JsonNode = { ...node };
  if (isJsonObject(layer.properties)) {
    layer.properties = Object.fromEntries(
      Object.entries(layer.properties).map(([key, value]) => [
        key,
        deletable(authoredLayer(value as JsonNode)),
      ]),
    );
    delete layer.required;
  }
  if (
    isJsonObject(layer.additionalProperties) &&
    Object.keys(layer.additionalProperties).length > 0
  ) {
    layer.additionalProperties = deletable(
      authoredLayer(layer.additionalProperties),
    );
  }
  return layer;
}

/**
 * The run schema an author writes, not the one the loader validates: a file
 * names a base with `extends` and states only its changes, so every key is
 * optional and a `null` removes an inherited one. The loader resolves that
 * chain and validates the merged config against `runConfigSchema`.
 */
function runLayerSchema(): JsonNode {
  const layer = authoredLayer(inputSchema(runConfigSchema));
  layer.properties = {
    /** Base run config this file overlays; resolved before validation. */
    extends: { type: "string", pattern: "\\S" },
    ...(layer.properties as JsonNode),
  };
  return layer;
}

/**
 * Every file shape the kernel owns, by the artifact name the file carries.
 * The schema-validation gate enforces the authored subset: `run` is an
 * unresolved layer while `record` and `status` are kernel-written history.
 * `gate` is the pin's own record, outside any repo, so it is validated only
 * when a launch reads it.
 */
type KernelSchemaExport = (source: FieldDescriptionSource) => JsonNode;

function demarcationSchema(
  schema: z.ZodType,
  family: FieldSchemaFamily,
): KernelSchemaExport {
  return (source) => fieldDescribedJsonSchema(schema, family, source, "input");
}

function plainSchema(schema: z.ZodType): KernelSchemaExport {
  return () => inputSchema(schema);
}

const kernelSchemas = {
  task: demarcationSchema(taskFrontmatterSchema, "task"),
  outcome: demarcationSchema(outcomeSchema, "outcome"),
  qa: demarcationSchema(qaOutcomeSchema, "outcome"),
  hold: demarcationSchema(holdFileSchema, "hold"),
  class: demarcationSchema(classSchema, "class"),
  infra: demarcationSchema(infraSchema, "infra"),
  gate: plainSchema(pinGateSchema), // the pin build's gate record; promote writes it, run reads it
  repo: plainSchema(repoConfigSchema),
  run: runLayerSchema,
  process: plainSchema(processOverrideSchema),
  status: plainSchema(statusSchema), // the status.json snapshot
  record: plainSchema(stepRecordSchema),
} satisfies Record<string, KernelSchemaExport>;

/** One kernel schema name in the generated set. */
type KernelSchemaName = keyof typeof kernelSchemas;

/**
 * The generated file name for one kernel schema. The LSP config and the
 * schema writer both take their file names from here, so editors map the
 * files the generator actually writes.
 */
export function kernelSchemaFileName(name: KernelSchemaName): string {
  return `${name}.schema.json`;
}

export function kernelSchemaFileNames(): string[] {
  return [
    ...(Object.keys(kernelSchemas) as KernelSchemaName[]).map(
      kernelSchemaFileName,
    ),
    ...Object.keys(NARROWED_OUTCOME_SCHEMAS).map(
      (contract) => `outcome-${contract}.schema.json`,
    ),
  ];
}

/**
 * The documents `writeKernelSchemas` writes, in write order: one
 * `{ file, json }` entry per kernel schema, followed by one
 * `outcome-<contract>` entry per narrowed outcome. `file` is the generated
 * file name and `json` its serialized contents.
 */
export function kernelSchemaOutputs(
  source: FieldDescriptionSource = defaultFieldDescriptions(),
): Array<{ file: string; json: string }> {
  const document = (file: string, schema: JsonNode) => ({
    file,
    json: `${JSON.stringify(schema, null, 2)}\n`,
  });
  return [
    ...Object.entries(kernelSchemas).map(([name, exported]) =>
      document(`${name}.schema.json`, exported(source)),
    ),
    ...Object.entries(NARROWED_OUTCOME_SCHEMAS).map(([contract, schema]) =>
      document(
        `outcome-${contract}.schema.json`,
        fieldDescribedJsonSchema(schema, "outcome", source, "input"),
      ),
    ),
  ];
}

/**
 * Writes one `<name>.schema.json` per kernel schema under `outDir` (created
 * when missing), followed by one `outcome-<contract>.schema.json` per
 * narrowed outcome, and returns the written paths in that order.
 */
export function writeKernelSchemas(
  outDir: string,
  source: FieldDescriptionSource = defaultFieldDescriptions(),
): string[] {
  const dir = path.resolve(outDir);
  fs.mkdirSync(dir, { recursive: true });
  return kernelSchemaOutputs(source).map((doc) => {
    const file = path.join(dir, doc.file);
    fs.writeFileSync(file, doc.json, "utf8");
    return file;
  });
}
