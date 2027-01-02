/** Read a record's output kind by what it recorded, never by its list position. */

import {
  type OutputKind,
  OUTPUT_KIND_NAMES,
  outputKindForName,
  type OutputKindName,
  taskOutputKindForStep,
} from "../output-kind.js";
import { flowStepById } from "../flow-steps.js";
import type { FlowStep, StepRecord } from "../types.js";
import type { Flow } from "./engine-types.js";

function recordedName(record: StepRecord): OutputKindName | undefined {
  const name = record.outputKind;
  return name !== undefined &&
    (OUTPUT_KIND_NAMES as readonly string[]).includes(name)
    ? name
    : undefined;
}

/**
 * The output kind a recorded turn ran under: its own recorded kind when it
 * has one, else the current step settings (legacy histories). An edited flow
 * therefore never turns an earlier turn into another kind.
 *
 * A record from another flow revision without a recorded kind falls back to
 * the generic/settler kind rather than the current step's settings, while
 * records from the same revision and legacy histories without a revision
 * still resolve through the current step settings.
 */
export function recordOutputKind(
  flow: Flow,
  record: StepRecord,
  options: { role?: "settler" | "general"; step?: FlowStep | undefined } = {},
): OutputKind {
  const name = recordedName(record);
  if (name !== undefined) return outputKindForName(name);
  const roleOptions = options.role === undefined ? {} : { role: options.role };
  if (
    record.flowRevision !== undefined &&
    record.flowRevision !== flow.revision
  ) {
    return taskOutputKindForStep(undefined, undefined, roleOptions);
  }
  const step =
    options.step !== undefined
      ? options.step
      : flowStepById(flow.definition, record.step);
  return taskOutputKindForStep(step, undefined, roleOptions);
}

/** Whether the recorded turn is a verdict, QA or adjudication turn. */
export function recordedVerdictKind(flow: Flow, record: StepRecord): boolean {
  const kind = recordOutputKind(flow, record);
  return kind.review || kind.qa || kind.adjudicates;
}
