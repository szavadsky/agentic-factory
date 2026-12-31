import fs from "node:fs";
import type { z } from "zod";
import { isJsonObject } from "../core/json.js";
import {
  isDevelopmentFlow,
  stepRequiresChangeSummary,
} from "./change-summary.js";
import { knownDebtIds } from "./derive.js";
import {
  jsonPathText,
  parseDroppingUnrecognizedKeys,
  parseYaml,
} from "./findings.js";
import {
  flowStepOutcomeSchema,
  generalOutcomeSchema,
  kernelStepOutcomeSchema,
  outcomeSchemaTakes,
  planReviewStepOutcomeSchema,
} from "./outcome-schemas.js";
import {
  KERNEL_TURN_STEPS,
  type KernelTurnStep,
  type OutcomeExpectation,
  type OutcomeSource,
  type StepOutcomeContract,
} from "./outcome-types.js";
import { packPreparerOutcomeSchema } from "./pack-prep-outcome.js";
import {
  isStoppedTaskSettlerStep,
  stoppedTaskSettlerStep,
} from "./pending-signal.js";
import { migrateStallRoutes } from "./types/outcome.js";
import {
  type ArchitectureFlow,
  type ArchitectureFlowStep,
  type FlowDefinition,
  type FlowStep,
  type Outcome,
  outcomeSchema,
  type ProcessConfig,
  type StepRecord,
  type TaskKind,
  type TaskTypeDefinition,
} from "./types.js";

export type {
  OutcomeExpectation,
  OutcomeSource,
  StepOutcomeContract,
} from "./outcome-types.js";

export class OutcomeInvalidError extends Error {
  constructor(public readonly findings: string[]) {
    super(findings.join("; "));
    this.name = "OutcomeInvalidError";
  }
}

/**
 * Appends the JSONPath of every key present in `raw` that `parsed` dropped,
 * walking matching plain objects and arrays recursively in delivered order.
 */
function collectDroppedKeys(
  raw: unknown,
  parsed: unknown,
  path: readonly PropertyKey[],
  out: string[],
): void {
  if (Array.isArray(raw) && Array.isArray(parsed)) {
    const length = Math.min(raw.length, parsed.length);
    for (let index = 0; index < length; index += 1) {
      collectDroppedKeys(raw[index], parsed[index], [...path, index], out);
    }
    return;
  }
  if (!isJsonObject(raw) || !isJsonObject(parsed)) return;
  for (const key of Object.keys(raw)) {
    const nextPath = [...path, key];
    if (!Object.hasOwn(parsed, key)) {
      out.push(jsonPathText(nextPath));
      continue;
    }
    collectDroppedKeys(raw[key], parsed[key], nextPath, out);
  }
}

/**
 * Parses one YAML/JSON outcome body, dropping unknown fields at any depth
 * (both strict `unrecognized_keys` and keys stripped by non-strict schemas)
 * and returning one advisory note per removed key in delivered order. The Zod
 * schemas stay unchanged so exported agent-facing schema files stay strict.
 */
export function parseOutcomeDetailed(
  text: string,
  schema: z.ZodType<Outcome> = outcomeSchema,
): { outcome: Outcome; advisories: string[] } {
  const yamlParsed = parseYaml(text);
  if (!yamlParsed.ok) {
    throw new OutcomeInvalidError([`not valid YAML: ${yamlParsed.message}`]);
  }
  const prepared = migrateStallRoutes(yamlParsed.value);
  const parsed = parseDroppingUnrecognizedKeys(schema, prepared, {
    rootLabel: "outcome",
  });
  if (!parsed.ok) {
    throw new OutcomeInvalidError(parsed.findings);
  }
  const dropped: string[] = [];
  collectDroppedKeys(prepared, parsed.data, [], dropped);
  const advisories = dropped.map(
    (jsonPath) => `invocation schema: ${jsonPath}: unexpected field`,
  );
  return { outcome: parsed.data, advisories };
}

/** Parses one YAML/JSON outcome body; zod is the only validator, dropping unknown fields. */
export function parseOutcome(
  text: string,
  schema: z.ZodType<Outcome> = outcomeSchema,
): Outcome {
  return parseOutcomeDetailed(text, schema).outcome;
}

function toOutcomeSource(
  text: string,
  source: "file" | "fenced",
  schema: z.ZodType<Outcome>,
): OutcomeSource {
  const parsed = parseOutcomeDetailed(text, schema);
  return {
    outcome: parsed.outcome,
    source,
    text,
    ...(parsed.advisories.length > 0 ? { advisories: parsed.advisories } : {}),
  };
}

/** Last fenced ```yaml / ```json block in a message, per LOG D6 fallback. */
export function fencedOutcome(text: string): string | null {
  const blocks = [...text.matchAll(/```(?:yaml|yml|json)?\s*\n([\s\S]*?)```/g)];
  const last = blocks.at(-1);
  return last?.[1] ?? null;
}

/**
 * Reads the outcome the agent wrote at `outcomePath`, then the final message's
 * fenced block. Throws OutcomeInvalidError only when a block was found but is
 * invalid; missing output is an empty finding list the caller turns into a
 * repair turn.
 */
export function readDeliveredOutcome(
  outcomePath: string,
  message: string,
  schema: z.ZodType<Outcome> = outcomeSchema,
): OutcomeSource | null {
  if (fs.existsSync(outcomePath)) {
    const text = fs.readFileSync(outcomePath, "utf8");
    try {
      return toOutcomeSource(text, "file", schema);
    } catch (err) {
      if (!(err instanceof OutcomeInvalidError)) throw err;
      // A malformed file still gets the fenced fallback.
      const fenced = fencedOutcome(message);
      if (fenced !== null) return toOutcomeSource(fenced, "fenced", schema);
      throw err;
    }
  }
  const fenced = fencedOutcome(message);
  if (fenced === null) return null;
  return toOutcomeSource(fenced, "fenced", schema);
}

/**
 * The one outcome field each expectation gates: a review delivers a verdict, a
 * QA step its nested accept-or-changes report, the architect step a decision,
 * `any` delivers any only if it chooses. The validator enforces the field and
 * the repair ask renders just that one, so a bare done is never asked for a
 * verdict.
 */
export function expectationField(
  expectation: OutcomeExpectation,
): "verdict" | "qa" | "decision" | undefined {
  if (expectation === "review") return "verdict";
  if (expectation === "qa") return "qa";
  if (expectation === "architect") return "decision";
  return undefined;
}

export { KERNEL_TURN_STEPS } from "./outcome-types.js";

/**
 * The one mapping a configured step's outcome contract uses: QA steps report
 * accept-or-changes, review and adjudicator steps a verdict, and every other
 * step accepts any outcome. Task-flow and architecture-flow steps share it.
 */
export function stepExpectation(step: {
  id: string;
  review?: boolean;
  qa?: boolean;
  adjudicate?: unknown;
}): OutcomeExpectation {
  if (step.qa) return "qa";
  if (step.review || step.adjudicate !== undefined) return "review";
  return "any";
}

/**
 * Maps a flow step id or kernel turn step to its outcome expectation: the
 * architect consult gates a decision, review steps a verdict, QA steps their
 * accept-or-changes report, kernel turn steps their expectation, and every
 * other configured step accepts any outcome. Task flows are consulted before
 * architecture flows. An id that is neither a flow step nor an architecture
 * flow step nor a kernel turn step nor a configured ingestion step is an
 * error, never an unenforced contract.
 */
export function expectationForStep(
  step: string | undefined,
  flows: Record<string, FlowDefinition>,
  ingestionIds: readonly string[] = [],
  architectureFlows: readonly ArchitectureFlow[] = [],
): OutcomeExpectation {
  if (!step) return "any";
  // A stopped-task settler turn answers through a review verdict; it is no configured flow step.
  if (isStoppedTaskSettlerStep(step)) return "review";
  if (Object.hasOwn(KERNEL_TURN_STEPS, step)) {
    return KERNEL_TURN_STEPS[step as KernelTurnStep];
  }
  const found = flowStepFor(step, flows);
  if (found) return stepExpectation(found);
  const architecture = architectureFlowStepFor(step, architectureFlows);
  if (architecture) return stepExpectation(architecture);
  // Ingestion agent steps are launched with no expectation, like any other.
  if (ingestionIds.includes(step)) return "any";
  throw new Error(`step "${step}" is not configured in the repo's flows`);
}

/** The first configured step with this id; step ids are kernel flow vocabulary. */
function flowStepFor(
  step: string,
  flows: Record<string, FlowDefinition>,
): FlowStep | undefined {
  for (const flow of Object.values(flows)) {
    const found = flow.steps.find((s) => s.id === step);
    if (found) return found;
  }
  return undefined;
}

/** The first configured architecture-flow step with this id; ids are the flow vocabulary. */
function architectureFlowStepFor(
  step: string,
  flows: readonly ArchitectureFlow[],
): ArchitectureFlowStep | undefined {
  for (const flow of flows) {
    const found = flow.steps.find((s) => s.id === step);
    if (found) return found;
  }
  return undefined;
}

/**
 * The schema an architecture-flow step's outcome is parsed with: the
 * pack-preparer step adds `packFullSections`, and every other step may raise
 * `planReview` findings, which the architect return collects. Such a step has
 * no `schema` key, so its role fixes the schema.
 */
export function architectStepOutcomeSchema(
  step: ArchitectureFlowStep,
): z.ZodType<Outcome> {
  return step.preparesPack
    ? packPreparerOutcomeSchema
    : planReviewStepOutcomeSchema;
}

/** The same schema by step id, for a caller that holds the flows and not the step. */
function architectStepOutcomeSchemaFor(
  stepId: string,
  architectureFlows: readonly ArchitectureFlow[],
): z.ZodType<Outcome> {
  const step = architectureFlowStepFor(stepId, architectureFlows);
  return step ? architectStepOutcomeSchema(step) : generalOutcomeSchema;
}

/**
 * Shared step→outcome contract for a task-flow step: the schema, expectation,
 * whether `changeSummary` is required, and the extra fields shown in the
 * step's outcome example. Shared across enforcement, prompt vars, CLI
 * validation, and prompt-dry-run so the field is shown iff required.
 */
export function flowStepOutcomeContract(
  step: FlowStep | undefined,
  kind: TaskKind | undefined,
  schema: z.ZodType<Outcome> = outcomeSchema,
): StepOutcomeContract {
  const expectation = step ? stepExpectation(step) : "any";
  const stepSchema = flowStepOutcomeSchema(step, schema);
  const requireChangeSummary =
    stepRequiresChangeSummary(step, kind) &&
    outcomeSchemaTakes(stepSchema, "changeSummary");
  return {
    schema: stepSchema,
    expectation,
    requireChangeSummary,
    requireFindingsForChanges: step?.adjudicate !== undefined,
    extraFields: requireChangeSummary ? ["changeSummary"] : [],
  };
}

/** Shared step→outcome contract for a built-in kernel turn step. */
export function kernelStepOutcomeContract(
  step: KernelTurnStep,
): StepOutcomeContract {
  return {
    schema: kernelStepOutcomeSchema(step),
    expectation: KERNEL_TURN_STEPS[step],
    requireChangeSummary: false,
    requireFindingsForChanges: false,
    extraFields: [],
  };
}

function matchingTaskFlowStep(
  flows: Record<string, FlowDefinition>,
  taskTypes: Record<string, TaskTypeDefinition> | undefined,
  predicate: (step: FlowStep) => boolean,
): { step: FlowStep; kind: TaskKind; flowSteps: FlowStep[] } | undefined {
  let first:
    | { step: FlowStep; kind: TaskKind; flowSteps: FlowStep[] }
    | undefined;
  for (const [flowName, flow] of Object.entries(flows)) {
    const kind: TaskKind = isDevelopmentFlow(flowName, flow, taskTypes)
      ? "development"
      : "spike";
    for (const step of flow.steps) {
      if (!predicate(step)) continue;
      const entry = { step, kind, flowSteps: flow.steps };
      if (!first) first = entry;
      if (stepRequiresChangeSummary(step, kind)) return entry;
    }
  }
  return first;
}

/**
 * Resolves the step→outcome contract from process config alone (when no task
 * file is at hand, as in standalone `factory validate` and `prompt-dry-run`).
 */
export function processStepOutcomeContract(
  stepId: string,
  process: Pick<
    ProcessConfig,
    "flows" | "taskTypes" | "ingestion" | "architecture"
  >,
): StepOutcomeContract & { step?: FlowStep; flowSteps?: FlowStep[] } {
  const matched = matchingTaskFlowStep(
    process.flows,
    process.taskTypes,
    (step) => step.id === stepId,
  );
  if (matched) {
    return {
      ...flowStepOutcomeContract(matched.step, matched.kind),
      step: matched.step,
      flowSteps: matched.flowSteps,
    };
  }
  // A signal raises the stopped-task settler turn, so no configured flow lists its step.
  if (isStoppedTaskSettlerStep(stepId)) {
    return flowStepOutcomeContract(
      stoppedTaskSettlerStep({ steps: [] }),
      undefined,
    );
  }
  if (Object.hasOwn(KERNEL_TURN_STEPS, stepId)) {
    return kernelStepOutcomeContract(stepId as KernelTurnStep);
  }
  const architectureFlows = process.architecture.flows ?? [];
  return {
    schema: architectStepOutcomeSchemaFor(stepId, architectureFlows),
    expectation: expectationForStep(
      stepId,
      process.flows,
      process.ingestion?.map((entry) => entry.id),
      architectureFlows,
    ),
    requireChangeSummary: false,
    requireFindingsForChanges: false,
    extraFields: [],
  };
}

/**
 * Resolves the prompt→outcome contract for a task-flow prompt template,
 * preferring a development-kind flow when the prompt is shared across flows.
 */
export function promptFlowStepOutcomeContract(
  process: Pick<ProcessConfig, "flows" | "taskTypes">,
  ownsPrompt: (step: FlowStep) => boolean,
): { prompt?: string; contract: StepOutcomeContract } | undefined {
  const matched = matchingTaskFlowStep(
    process.flows,
    process.taskTypes,
    ownsPrompt,
  );
  if (!matched) return undefined;
  return {
    prompt: matched.step.prompt,
    contract: flowStepOutcomeContract(matched.step, matched.kind),
  };
}

/**
 * The debt ids `ownRecordId`'s outcome may close: its own record is in the tree
 * once its file is written, but its ids exist from the next ingest on.
 */
export function citableDebtIds(
  records: readonly StepRecord[],
  ownRecordId: string,
): Set<string> {
  const known = knownDebtIds(records);
  const own = `${ownRecordId}#`;
  for (const id of known) if (id.startsWith(own)) known.delete(id);
  return known;
}

/** The synthetic outcome after failed repairs; an invalid outcome past repair is failed (KERNEL0 §4). */
export function failedOutcome(findings: string[]): Outcome {
  return {
    status: "failed",
    summary: `invalid outcome: ${findings.join("; ")}`,
    concerns: [],
    forward: [],
  };
}
