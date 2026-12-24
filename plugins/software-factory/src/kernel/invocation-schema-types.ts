/** Public shapes for per-invocation flat YAML schemas written to launch folders. */

import type { z } from "zod";
import type { NarrowingSchemas } from "./acceptance/types.js";
import type { JsonNode } from "./json-schema-types.js";
import type { OutcomeExpectation } from "./outcome-types.js";
import type { Outcome, TaskKind } from "./types.js";

/** Structured deliverable kinds whose flat schema YAML can live in a launch folder. */
export type InvocationDeliverableKind =
  "outcome" | "class" | "task" | "hold" | "infra";

/** One deliverable path or directory the step's `validate.ts` checks when run without args. */
export type DeliverableTarget =
  | {
      kind: "file";
      path: string;
      /** When true, missing file is a validation failure; otherwise checked only when present. */
      required?: boolean;
    }
  | {
      kind: "dir";
      path: string;
      /** Lower-case extensions including the leading dot, e.g. `[".md"]`. */
      extensions: readonly string[];
      /**
       * When true, validating the first matching file validates the entire
       * directory (used for `tasks/`, where `factory validate` checks siblings
       * and the dependency graph together).
       */
      validateDirectoryViaFirstFile?: boolean;
    };

/** Resolved invocation contract governing which fields and enum values a turn accepts. */
export interface InvocationSchemaContract {
  /** Step id (e.g. `architect`, `implement`, `review`, `qa`, `pm`, `front`). */
  step?: string;
  /** Prompt name used for outcome example generation. */
  prompt: string;
  /** Outcome expectation from `flowStepOutcomeContract` or `KERNEL_TURN_STEPS`. */
  expectation: OutcomeExpectation;
  /** Zod outcome schema enforced for this turn. */
  outcomeSchema: z.ZodType<Outcome>;
  /** True for task-flow steps; false for kernel, boundary and architecture-flow steps. */
  isTaskStep: boolean;
  /** Task kind when running a task-flow step. */
  taskKind?: TaskKind;
  /** Whether this review or QA call is the last call (`changes` verdict unavailable). */
  lastCall?: boolean;
  /** Whether `changeSummary` is required on a completed outcome. */
  requireChangeSummary?: boolean;
  /** Extra outcome fields requested for this turn (e.g. `cicdConcern`, `packFullSections`); `upscope` marks the last agent of a standalone task. */
  extraFields?: readonly string[];
  /** Whether PM `steerRoutes[].epics` is attributable (depth-2 top PM with registered epics). */
  epicsAttributable?: boolean;
  /** Structured deliverables written by this invocation; defaults from step/prompt. */
  deliverables?: readonly InvocationDeliverableKind[];
}

/** One generated flat schema YAML ready to write under a step directory. */
export interface InvocationSchemaEntry {
  kind: InvocationDeliverableKind;
  /** Step-relative path, e.g. `schemas/outcome.schema.yaml`. */
  file: string;
  /** Flattened, described, narrowed JSON Schema object with root `examples`. */
  schema: JsonNode;
  /** YAML serialization of `schema`. */
  yaml: string;
  /** The schema before and after narrowing, when the kind is narrowed. */
  narrowing?: NarrowingSchemas;
  /** Refused examples or evaluator faults; recorded as notes, never thrown. */
  notes?: readonly string[];
}
