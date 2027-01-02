/**
 * Filled outcome examples rendered from a kernel outcome schema and the step's
 * expectation. A prompt shows one complete outcome for the step and one valid
 * alternative, so the agent copies a working shape instead of interpreting a
 * skeleton. Every value comes from the same schema `factory validate` reads.
 */
import { Document, isMap, isScalar, isSeq, Scalar } from "yaml";
import { z } from "zod";
import { type JsonNode, resolveNode } from "./json-schema.js";
import type { OutcomeExamples } from "./outcome-example-types.js";
import type { OutcomeExpectation } from "./outcome-types.js";
import type { OutputKind } from "./output-kind.js";
import { type Outcome, outcomeSchema } from "./types.js";

/** The unconditional outcome fields every turn delivers. */
const BASE_OUTCOME_FIELDS = [
  "version",
  "status",
  "ending",
  "summary",
  "remarkables",
  "concerns",
  "steerAnswers",
  "debtClosed",
];

/**
 * Reporting fields a prompt's turns deliver beyond the base shape and the one
 * field its expectation gates: the PM routes steers, stalls and plan-check
 * follow-ups, and the tech lead reports a plan check. An ask-only field arrives
 * through `extraFields`, so an unasked step's example does not show it.
 */
const PROMPT_OUTCOME_FIELDS: Record<string, string[]> = {
  architect: [
    "planReviewMarks",
    "epicConsults",
    "statusReviewAnswers",
    "decisions",
    "tradeoffs",
  ],
  "architect-brief": ["decisions", "tradeoffs"],
  "architect-review-return": ["planReviewMarks"],
  implementer: ["replies"],
  "pack-preparer": ["packSections"],
  pm: ["steerRoutes", "stallRoutes", "planCheckRoutes"],
  "tech-lead": ["planCheck"],
  "tech-lead-review": ["executionReview"],
  codereview: ["planReview"],
  "review-architect": ["planReview"],
  reviewer: ["findings", "gateAdjudications"],
  adjudicator: ["findings", "gateAdjudications"],
  "stopped-task-settler": ["gateAdjudications"],
};

/** Sample prose per schema leaf; the path includes `[]` for an array's items. */
const SAMPLE_TEXT: Readonly<Record<string, string>> = {
  summary: "the requested work is complete and the gates pass",
  "remarkables[]": "tests now run with at most 6 workers",
  "concerns[].text": "the retry path has no test without a live harness",
  "concerns[].evidence": "test/prompts.test.ts",
  "concernDismissals[].id": "c1",
  "concernDismissals[].reason": "the concern no longer applies",
  "steerAnswers[].steer": "s1",
  "steerAnswers[].answer": "the API stays stable",
  "replies[].reply": "fixed in the code; the test covers it",
  "statusReviewAnswers[].answer":
    "the task merged in iteration 2; record 00042 carries the review verdict",
  "steerRoutes[].steer": "s1",
  "steerRoutes[].answer": "the API stays stable",
  "steerRoutes[].epics[]": "alpha",
  "stallRoutes[].slug": "alpha",
  "stallRoutes[].reason": "the parked cause no longer applies",
  "planCheck.evidence[].item": "outcome-examples",
  "planCheck.evidence[].evidence": "test/prompts.test.ts",
  "planCheck.followUps[].slug": "alpha",
  "planCheck.followUps[].dep": "beta",
  "planCheck.followUps[].reason": "dependency beta is parked",
  "executionReview.decisions[].slug": "alpha",
  "executionReview.decisions[].reason": "what two later tasks build on",
  "executionReview.concerns[].id": "c1",
  "executionReview.concerns[].slug": "alpha",
  "executionReview.concerns[].reason": "the change belongs into this task",
  "executionReview.ask":
    "keep the reader of old records, or drop it? beta waits for the answer",
  "planReview.technical[].planLine":
    "- `outcome-examples` — render a filled outcome example per step",
  "planReview.technical[].finding":
    "the plan assumes a prompt helper the repo lacks; name the helper or drop the assumption",
  "planReview.planNotes[].planLine":
    "Done when: every flow step's example passes `validate`",
  "planReview.planNotes[].finding":
    "the done-when names no command; name `bun test test/prompts.test.ts`",
  "planCheckRoutes[].slug": "alpha",
  "planCheckRoutes[].reason": "the follow-up retries the turn",
  "epicConsults[]": "alpha",
  "cicdConcern.summary": "goal-branch CI workflow fails on tests gate",
  "cicdConcern.evidence": "gh run view 1234 failed on unit tests",
  changeSummary: "add change summary to development task outcomes",
  "decisions[].decision": "use a single shared outcome example generator",
  "decisions[].options[]": "render per step vs render one global example",
  "decisions[].rationale":
    "one generator keeps every prompt's example valid against the same schema",
  "tradeoffs[]": "extra prompt tokens for a fuller example",
  "qa.findings[]": "the done-when needs a failing case in test/prompts.test.ts",
  "findings[]": "the done-when needs a failing case in test/prompts.test.ts",
  "gateAdjudications[].gate": "tests",
  "gateAdjudications[].test": "test/kernel/widget.test.ts",
  "gateAdjudications[].evidence":
    "the same case fails on the base gates and passes on rerun with no load; untouched by this diff",
};

/** Enum leaves whose first value is not the illustrative one. */
const SAMPLE_ENUM: Readonly<Record<string, string>> = {
  "cicdConcern.kind": "failing",
  "packSections[]": "planCheck",
  "planCheck.followUps[].kind": "missing-dep",
  "executionReview.consult": "brief",
};

/**
 * Arrays whose example is empty: a `debtClosed` entry cites an id only ingest
 * can assign, so any sample id fails `validate` where the outcome is written.
 * The key stays visible; the entry prose is in plan-rules.
 */
const EMPTY_SAMPLE_ARRAYS: ReadonlySet<string> = new Set(["debtClosed"]);

/**
 * Leaf keys whose strings are prose: every one renders as a block scalar, so
 * an unquoted colon in free text can never read as a nested mapping when an
 * agent copies the example. Enums, slugs and ids stay plain.
 */
const PROSE_FIELDS: ReadonlySet<string> = new Set([
  "answer",
  "changeSummary",
  "evidence",
  "finding",
  "findings",
  "note",
  "planLine",
  "options",
  "rationale",
  "reason",
  "remarkables",
  "reply",
  "summary",
  "text",
  "tradeoffs",
]);

/** Marks every string at a prose leaf as a literal block scalar. */
function markProse(node: unknown, prose: boolean): void {
  if (isScalar(node)) {
    if (prose && typeof node.value === "string") {
      node.type = Scalar.BLOCK_LITERAL;
    }
    return;
  }
  if (isSeq(node)) {
    for (const item of node.items) markProse(item, prose);
    return;
  }
  if (!isMap(node)) return;
  for (const pair of node.items) {
    const key = isScalar(pair.key) ? String(pair.key.value) : undefined;
    markProse(pair.value, key !== undefined && PROSE_FIELDS.has(key));
  }
}

interface JsonRoot extends JsonNode {
  $defs?: Record<string, JsonNode>;
}

/** One enum leaf: the illustrative override when the schema allows it. */
function enumSample(node: JsonNode, path: string): unknown {
  const override = SAMPLE_ENUM[path];
  if (override !== undefined && node.enum?.includes(override)) return override;
  return node.enum?.[0];
}

function unionSample(
  node: JsonNode,
  defs: Record<string, JsonNode>,
  path: string,
): unknown {
  const [first] = node.anyOf ?? (node as { oneOf?: JsonNode[] }).oneOf ?? [];
  if (!first) throw new Error(`schema union at ${path} has no branch`);
  return sampleNode(first, defs, path);
}

function arraySample(
  node: JsonNode,
  defs: Record<string, JsonNode>,
  path: string,
): unknown {
  if (EMPTY_SAMPLE_ARRAYS.has(path)) return [];
  if (!node.items) throw new Error(`schema array at ${path} has no items`);
  return [sampleNode(node.items, defs, `${path}[]`)];
}

function objectSample(
  node: JsonNode,
  defs: Record<string, JsonNode>,
  path: string,
): unknown {
  if (!node.properties) {
    throw new Error(`schema object at ${path} has no properties`);
  }
  const sample: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(node.properties)) {
    sample[key] = sampleNode(value, defs, `${path}.${key}`);
  }
  return sample;
}

function scalarSample(node: JsonNode, path: string): unknown {
  if (node.type === "integer" || node.type === "number") return 1;
  if (node.type === "boolean") return true;
  if (node.type === "string") {
    const leaf = path.split(".").at(-1)?.replace("[]", "") ?? "value";
    return SAMPLE_TEXT[path] ?? `example ${leaf}`;
  }
  throw new Error(`schema node at ${path} has no sample value`);
}

/** One sample value for a schema node; arrays hold one item, objects every key. */
function sampleNode(
  raw: JsonNode,
  defs: Record<string, JsonNode>,
  path: string,
): unknown {
  const node = resolveNode(raw, defs);
  if (node.const !== undefined) return node.const;
  if (node.enum) return enumSample(node, path);
  if (node.anyOf || (node as { oneOf?: JsonNode[] }).oneOf)
    return unionSample(node, defs, path);
  if (node.type === "array") return arraySample(node, defs, path);
  if (node.type === "object") return objectSample(node, defs, path);
  return scalarSample(node, path);
}

type ExampleOutput = OutputKind | OutcomeExpectation;

function exampleProfile(output: ExampleOutput) {
  if (typeof output === "string") {
    const legacy = output as string;
    const review = legacy === "review";
    const qa = legacy === "qa";
    const architect = legacy === "architect";
    return {
      gate: review
        ? ("verdict" as const)
        : architect
          ? ("decision" as const)
          : undefined,
      offersDismiss: review,
      architect,
      review,
      qa,
    };
  }
  return {
    gate: output.gate,
    offersDismiss: output.offersDismiss,
    architect: false,
    review: output.review,
    qa: output.qa,
  };
}

/** The top-level fields a prompt's step writes, in schema order. */
function exampleFields(
  prompt: string,
  output: ExampleOutput,
  extraFields: readonly string[] = [],
): Set<string> {
  const profile = exampleProfile(output);
  const fields = new Set([
    ...BASE_OUTCOME_FIELDS,
    ...(PROMPT_OUTCOME_FIELDS[prompt] ?? []),
    ...(profile.gate ? [profile.gate] : []),
    ...extraFields,
  ]);
  return fields;
}

/**
 * `epics` is valid only on a depth-2 top PM's `architect` route, which the
 * schema cannot say; the prompt documents it where it applies, so the shared
 * example never shows an attribution a depth-1 or epic PM would be refused.
 */
function withoutEpicAttribution(routes: unknown[]): unknown[] {
  return routes.map((route) => {
    const { epics: _epics, ...rest } = route as Record<string, unknown>;
    return rest;
  });
}

/**
 * The schema cannot say that `milestone` and `concerns` are valid only on a
 * `new` follow-up, nor that a concern id must be open; the sample drops both
 * where the plan-check validator would refuse them and lists no concerns (the
 * prompt documents their entries), so the example passes in a goal with no
 * open concerns.
 */
function withValidPlanCheck(planCheck: Record<string, unknown>): void {
  type Item = Record<string, unknown>;
  const strip = (items: unknown, key: string, keep: (item: Item) => boolean) =>
    Array.isArray(items)
      ? items.map((item: Item) => {
          if (keep(item)) return item;
          const { [key]: _dropped, ...rest } = item;
          return rest;
        })
      : items;
  planCheck.followUps = strip(
    planCheck.followUps,
    "milestone",
    (followUp) => followUp.kind === "new",
  );
  planCheck.followUps = strip(
    planCheck.followUps,
    "concerns",
    (followUp) => followUp.kind === "new",
  );
  planCheck.concerns = [];
}

const TASK_PROMPTS = new Set([
  "implementer",
  "adjudicator",
  "stopped-task-settler",
]);

function droppedDecisionField(
  prompt: string,
  output: ExampleOutput,
  properties: Record<string, JsonNode>,
  fields: Set<string>,
): "status" | "ending" | undefined {
  if (
    !fields.has("status") ||
    !fields.has("ending") ||
    !("status" in properties) ||
    !("ending" in properties)
  ) {
    return undefined;
  }
  const profile = exampleProfile(output);
  const pickEnding =
    profile.gate === "verdict" || profile.qa || TASK_PROMPTS.has(prompt);
  return pickEnding ? "status" : "ending";
}

/** One schema's filled sample for a step, narrowed to the fields it writes. */
function sampleOutcome(
  prompt: string,
  output: ExampleOutput,
  schema: z.ZodType<Outcome>,
  extraFields: readonly string[] = [],
): Record<string, unknown> {
  const root = z.toJSONSchema(schema) as JsonRoot;
  if (root.type !== "object" || !root.properties) {
    throw new Error("outcome example needs a top-level object schema");
  }
  const profile = exampleProfile(output);
  const fields = exampleFields(prompt, output, extraFields);
  const defs = root.$defs ?? {};
  const dropped = droppedDecisionField(prompt, output, root.properties, fields);
  const sample: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(root.properties)) {
    if (!fields.has(key) || key === dropped) continue;
    sample[key] =
      key === "ending" ? { ending: "integrate" } : sampleNode(value, defs, key);
  }
  if (profile.qa) {
    sample.qa = { verdict: "accept", findings: [] };
  }
  if (Array.isArray(sample.steerRoutes)) {
    sample.steerRoutes = withoutEpicAttribution(sample.steerRoutes);
  }
  if (sample.planCheck) {
    withValidPlanCheck(sample.planCheck as Record<string, unknown>);
  }
  if (!profile.offersDismiss && Array.isArray(sample.concerns)) {
    sample.concerns = (sample.concerns as Record<string, unknown>[]).map(
      ({ dismiss: _dismiss, ...concern }) => concern,
    );
  }
  return sample;
}

/**
 * A filled example and its alternative for one step. A review shows the other
 * verdict, QA the other QA verdict and the architect the other decision; every
 * other step's alternative is the same outcome. The variable renders the
 * alternative as one compact line naming only the fields whose values differ,
 * and renders nothing when no value is gated.
 */
export function outcomeExamples(
  prompt: string,
  output: ExampleOutput,
  schema: z.ZodType<Outcome> = outcomeSchema,
  extraFields: readonly string[] = [],
): OutcomeExamples {
  const profile = exampleProfile(output);
  const sample = sampleOutcome(prompt, output, schema, extraFields);
  const alternative = structuredClone(sample);
  if (profile.gate === "verdict") alternative.verdict = "changes";
  if (profile.gate === "decision") alternative.decision = "done";
  if (profile.qa) {
    alternative.qa = {
      verdict: "changes",
      findings: [SAMPLE_TEXT["qa.findings[]"]],
    };
  }
  return {
    // Validate without parsing away the kept shape: `parse` adds schema
    // defaults, and the legacy `forward` field must not be shown.
    primary: validatedSample(schema, sample),
    alternative: validatedSample(schema, alternative),
  };
}

/** A sample the schema accepts, rendered as the sample itself. */
function validatedSample(
  schema: z.ZodType<Outcome>,
  sample: Record<string, unknown>,
): Outcome {
  schema.parse(sample);
  return sample as Outcome;
}

function fence(outcome: Outcome): string {
  const doc = new Document(outcome);
  markProse(doc.contents, false);
  return `\`\`\`yaml\n${doc.toString({ lineWidth: 0 }).trimEnd()}\n\`\`\``;
}

/** A primitive as text, an object or array as JSON. */
function inlineValue(value: unknown): string {
  if (value !== null && typeof value === "object") {
    return JSON.stringify(value);
  }
  return String(value);
}

/**
 * The alternative's one compact line: only the fields whose values differ.
 * A step with no gated alternative renders none: the outcome partial already
 * states the fenced-block channel, so repeating it here costs tokens.
 */
function alternativeLine(
  primary: Outcome,
  alternative: Outcome,
  output: ExampleOutput,
): string | null {
  if (exampleProfile(output).gate === undefined) return null;
  const before = primary as unknown as Record<string, unknown>;
  const after = alternative as unknown as Record<string, unknown>;
  const fields = [
    ...new Set([...Object.keys(before), ...Object.keys(after)]),
  ].filter(
    (field) => JSON.stringify(before[field]) !== JSON.stringify(after[field]),
  );
  const changes = fields.map(
    (field) => `\`${field}: ${inlineValue(after[field])}\``,
  );
  return `Also valid: ${changes.join(", ")}.`;
}

/**
 * The `outcome_schema` prompt variable: a filled, valid outcome example and,
 * when the step gates one value, one compact line naming the differing fields
 * of the other valid value.
 */
export function outcomeExampleVar(
  prompt: string,
  output: ExampleOutput,
  schema: z.ZodType<Outcome> = outcomeSchema,
  extraFields: readonly string[] = [],
): string {
  const { primary, alternative } = outcomeExamples(
    prompt,
    output,
    schema,
    extraFields,
  );
  const lines = ["A complete outcome for this step:", "", fence(primary)];
  const extra = alternativeLine(primary, alternative, output);
  if (extra !== null) lines.push("", extra);
  return lines.join("\n");
}
