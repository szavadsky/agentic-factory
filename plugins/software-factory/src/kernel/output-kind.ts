/**
 * One object per task-leg output kind: its schema, delivery contract and the
 * single routing decision it makes. Other task-leg code (reducer, live
 * settlement, validation command, metrics) asks these objects instead of
 * reading an outcome's raw fields to choose a next step.
 */

import type { z } from "zod";
import { makeCause, outcomeParkCause } from "./cause.js";
import {
  generalOutcomeSchema,
  OUTCOME_SCHEMAS,
  outcomeSchema,
  outcomeSchemaFor,
  outcomeSchemaNames,
  outcomeSchemaTakes,
} from "./outcome-schemas.js";
import {
  changeSummaryFindings,
  formatSchemaIssues,
  knownDebtFindings,
  outcomeCompleted,
  outcomeFailedOrBlocked,
  outcomeHasAnswer,
  outcomeHasFindings,
  outcomeRequestsChanges,
  outcomeUpscope,
  outcomeVerdictOf,
  qaFindings,
  qaReportOf,
  verdictFindings,
} from "./output-kind-checks.js";
import type {
  Decision,
  OutputKind,
  OutputKindName,
  TurnFacts,
} from "./output-kind-types.js";
import { isStoppedTaskSettlerStep } from "./pending-signal.js";
import type { QaReport } from "./qa-types.js";
import { endingCause, endingConcern } from "./task-ending.js";
import type {
  Cause,
  Concern,
  FlowStep,
  LaunchKind,
  Outcome,
  ReviewVerdict,
} from "./types.js";

export {
  dropUnofferedDismissals,
  outcomeCompleted,
  outcomeHasAnswer,
  outcomeUpscope,
  outcomeVerdictOf,
  qaReportOf,
} from "./output-kind-checks.js";
export { OUTPUT_KIND_NAMES } from "./output-kind-types.js";
export type {
  Decision,
  OutputKind,
  OutputKindName,
} from "./output-kind-types.js";

class TaskOutputKind implements OutputKind {
  readonly gate?: "verdict" | "qa";
  readonly deliverable: string;
  readonly offersDismiss: boolean;
  readonly requiresFindingsForChanges: boolean;
  readonly review: boolean;
  readonly qa: boolean;
  readonly adjudicates: boolean;
  readonly label: string;

  constructor(
    readonly name: OutputKindName,
    readonly schema: z.ZodType<Outcome>,
    readonly summarizesChanges: boolean,
    options: {
      gate?: "verdict" | "qa";
      requiresFindingsForChanges?: boolean;
      label?: string;
    } = {},
  ) {
    this.gate = options.gate;
    this.deliverable =
      this.gate === "verdict"
        ? "verdict"
        : this.gate === "qa"
          ? "qa verdict"
          : "outcome";
    this.offersDismiss = this.gate === "verdict";
    this.requiresFindingsForChanges =
      options.requiresFindingsForChanges === true;
    this.review = this.gate === "verdict" && name !== "adjudication";
    this.adjudicates = name === "adjudication";
    this.qa = this.gate === "qa";
    this.label =
      options.label ??
      (this.adjudicates ? "adjudicate" : name === "settler" ? "settler" : name);
  }

  check(raw: unknown, turn: TurnFacts = {}): string[] {
    const parsed = this.schema.safeParse(raw);
    if (!parsed.success) return formatSchemaIssues(parsed.error);
    const outcome = parsed.data as Outcome;
    return [
      ...verdictFindings(this, outcome, turn),
      ...qaFindings(this, outcome, turn),
      ...knownDebtFindings(outcome, turn),
      ...changeSummaryFindings(this, outcome, turn),
    ];
  }

  decide(output: Outcome | undefined): Decision | undefined {
    if (!output) return undefined;
    const ending = output.ending;
    if (ending !== undefined) {
      if (ending.ending === "no-commit")
        return { kind: "end", why: ending.why };
      if (ending.ending === "do-not-integrate") {
        return { kind: "end", why: "do-not-integrate" };
      }
      return this.answer(output);
    }
    if (output.status === "blocked") return { kind: "end", why: "blocked" };
    if (output.status === "failed") return { kind: "end", why: "failed" };
    if (output.status === "done") return this.answer(output);
    return undefined;
  }

  private answer(output: Outcome): Decision | undefined {
    if (this.gate === "verdict") {
      if (output.verdict === "approve") return { kind: "pass" };
      if (output.verdict === "changes") return { kind: "changes" };
      if (output.verdict === "reject") return { kind: "changes", reject: true };
      return undefined;
    }
    if (this.gate === "qa") {
      const qa = qaReportOf(output);
      if (qa?.verdict === "accept") return { kind: "pass" };
      if (qa?.verdict === "changes") return { kind: "changes" };
      return undefined;
    }
    return { kind: "pass" };
  }

  signalEvidence(
    output: Outcome | undefined,
    turn: TurnFacts = {},
  ): string | undefined {
    if (this.gate === undefined) return undefined;
    const summary = output?.summary ?? "no summary";
    const missing =
      this.gate === "qa"
        ? `qa turn delivered no qa verdict: ${summary}`
        : `${this.label} turn delivered no review verdict: ${summary}`;
    if (!output || !outcomeHasAnswer(output)) return missing;
    const ending = output.ending;
    if (ending !== undefined && ending.ending !== "integrate") return undefined;
    if (
      ending === undefined &&
      output.status !== undefined &&
      output.status !== "done"
    ) {
      return undefined;
    }
    if (!outcomeCompleted(output)) return undefined;
    return this.gate === "qa"
      ? this.qaSignalEvidence(output, summary, turn)
      : this.reviewSignalEvidence(output, summary, turn);
  }

  private reviewSignalEvidence(
    output: Outcome,
    summary: string,
    turn: TurnFacts,
  ): string | undefined {
    if (!output.verdict) {
      return `${this.label} turn delivered no review verdict: ${summary}`;
    }
    if (output.verdict === "changes" && turn.lastCall === true) {
      return this.label === "settler"
        ? `changes on the last settler call: ${summary}`
        : `changes on the last review call: ${summary}`;
    }
    return undefined;
  }

  private qaSignalEvidence(
    output: Outcome,
    summary: string,
    turn: TurnFacts,
  ): string | undefined {
    const qa = qaReportOf(output);
    if (!qa) return `qa turn delivered no qa verdict: ${summary}`;
    if (qa.verdict !== "changes") return undefined;
    if (turn.lastCall === true) {
      return `qa changes on the last acceptance call: ${summary}`;
    }
    if (qa.findings.length === 0) {
      return `qa changes without findings: ${summary}`;
    }
    return undefined;
  }
  hasAnswer(output: Outcome | undefined): boolean {
    return outcomeHasAnswer(output);
  }

  isCompleted(output: Outcome | undefined): boolean {
    return outcomeCompleted(output);
  }

  isFailedOrBlocked(output: Outcome | undefined): boolean {
    return outcomeFailedOrBlocked(output);
  }

  upscope(output: Outcome | undefined): string | undefined {
    return outcomeUpscope(output);
  }

  verdictOf(output: Outcome | undefined): ReviewVerdict | undefined {
    return outcomeVerdictOf(output);
  }

  qaReport(output: Outcome | undefined): QaReport | undefined {
    return qaReportOf(output);
  }

  hasFindings(output: Outcome | undefined): boolean {
    return outcomeHasFindings(output);
  }

  findingsOf(output: Outcome | undefined): readonly string[] {
    return output?.findings ?? [];
  }

  replyCount(output: Outcome | undefined): number {
    return output?.replies?.length ?? 0;
  }

  repliesOf(output: Outcome | undefined): NonNullable<Outcome["replies"]> {
    return output?.replies ?? [];
  }

  requestsChanges(output: Outcome | undefined): boolean {
    if (this.gate === "qa") return qaReportOf(output)?.verdict === "changes";
    return outcomeRequestsChanges(output);
  }

  launchKind(output: Outcome | undefined): LaunchKind | undefined {
    if (this.gate === "verdict" && outcomeRequestsChanges(output)) {
      return "change-request";
    }
    if (this.gate === "qa" && qaReportOf(output)?.verdict === "changes") {
      return "qa-finding";
    }
    if (outcomeFailedOrBlocked(output)) return "failure";
    return undefined;
  }

  endCause(output: Outcome | undefined): Cause | undefined {
    if (!output) return undefined;
    if (output.ending !== undefined) {
      if (output.ending.ending === "integrate") return undefined;
      return endingCause(output.ending);
    }
    if (output.status === "blocked" || output.status === "failed") {
      return outcomeParkCause(output.status, output.summary);
    }
    return undefined;
  }

  endConcern(
    slug: string,
    output: Outcome | undefined,
    evidence?: string,
  ): Concern | undefined {
    if (!output?.ending || output.ending.ending === "integrate") {
      return undefined;
    }
    return endingConcern(slug, output.ending, evidence);
  }
}

function makeTaskKind(
  name: OutputKindName,
  schema: z.ZodType<Outcome>,
  options: {
    gate?: "verdict" | "qa";
    requiresFindingsForChanges?: boolean;
    summarizesChanges?: boolean;
    label?: string;
  } = {},
): TaskOutputKind {
  const summarizes =
    options.summarizesChanges ??
    (name === "implement" || name === "review" || name === "adjudication");
  return new TaskOutputKind(name, schema, summarizes, options);
}

const ROLE_OPTIONS = {
  implement: {},
  review: { gate: "verdict" as const },
  settler: {
    gate: "verdict" as const,
    summarizesChanges: false,
    label: "settler",
  },
  adjudication: {
    gate: "verdict" as const,
    requiresFindingsForChanges: true,
  },
  qa: { gate: "qa" as const, summarizesChanges: false },
  general: { summarizesChanges: false },
};

export const implementOutput: OutputKind = makeTaskKind(
  "implement",
  OUTCOME_SCHEMAS.implement,
);

export const reviewOutput: OutputKind = makeTaskKind(
  "review",
  OUTCOME_SCHEMAS.review,
  ROLE_OPTIONS.review,
);

export const adjudicationOutput: OutputKind = makeTaskKind(
  "adjudication",
  OUTCOME_SCHEMAS.review,
  ROLE_OPTIONS.adjudication,
);

export const qaOutput: OutputKind = makeTaskKind(
  "qa",
  OUTCOME_SCHEMAS.qa,
  ROLE_OPTIONS.qa,
);

export const generalOutput: OutputKind = makeTaskKind(
  "general",
  generalOutcomeSchema,
  ROLE_OPTIONS.general,
);

/** Older task facts named a review/QA expectation; map those to output kinds. */
export function legacyOutputKindName(
  expectation: string | undefined,
): OutputKindName | undefined {
  if (expectation === "review") return "review";
  if (expectation === "qa") return "qa";
  return undefined;
}

/** The task output kind by its serializable name, with an optional schema override. */
export function outputKindForName(
  name: OutputKindName,
  schema?: z.ZodType<Outcome>,
): OutputKind {
  switch (name) {
    case "implement":
      return schema === undefined || schema === OUTCOME_SCHEMAS.implement
        ? implementOutput
        : makeTaskKind("implement", schema);
    case "review":
      return schema === undefined || schema === OUTCOME_SCHEMAS.review
        ? reviewOutput
        : makeTaskKind("review", schema, ROLE_OPTIONS.review);
    case "settler":
      return schema === undefined || schema === OUTCOME_SCHEMAS.review
        ? makeTaskKind("settler", OUTCOME_SCHEMAS.review, ROLE_OPTIONS.settler)
        : makeTaskKind("settler", schema, ROLE_OPTIONS.settler);
    case "adjudication":
      return schema === undefined || schema === OUTCOME_SCHEMAS.review
        ? adjudicationOutput
        : makeTaskKind("adjudication", schema, ROLE_OPTIONS.adjudication);
    case "qa":
      return schema === undefined || schema === OUTCOME_SCHEMAS.qa
        ? qaOutput
        : makeTaskKind("qa", schema, ROLE_OPTIONS.qa);
    case "general":
      return schema === undefined || schema === generalOutcomeSchema
        ? generalOutput
        : makeTaskKind("general", schema, ROLE_OPTIONS.general);
  }
}

function outputRoleOf(step: FlowStep | undefined): OutputKindName {
  if (!step) return "general";
  if (step.qa) return "qa";
  if (step.adjudicate !== undefined) return "adjudication";
  if (step.review) return "review";
  return "implement";
}

function schemaOfStep(
  step: FlowStep | undefined,
  fallback: z.ZodType<Outcome>,
): z.ZodType<Outcome> {
  if (step?.schema !== undefined) {
    const explicit = outcomeSchemaFor(step.schema);
    if (!explicit) {
      throw new Error(
        `step "${step.id}" names schema "${step.schema}": not a kernel outcome schema (${outcomeSchemaNames()})`,
      );
    }
    return explicit;
  }
  if (step?.qa) return OUTCOME_SCHEMAS.qa;
  if (step?.review || step?.adjudicate !== undefined) {
    return OUTCOME_SCHEMAS.review;
  }
  if (fallback !== outcomeSchema) return fallback;
  return generalOutcomeSchema;
}

/**
 * The output kind a task-flow step delivers. Step flags/schema choose the
 * kind; `fallback` carries the task type's declared schema when the step
 * names none.
 */
export function taskOutputKindForStep(
  step: FlowStep | undefined,
  fallback: z.ZodType<Outcome> = outcomeSchema,
  options: { role?: "settler" | "general" } = {},
): OutputKind {
  const stopped =
    options.role === "settler" ||
    (step !== undefined && isStoppedTaskSettlerStep(step));
  // A settler answers with a verdict, whatever its target step otherwise delivers.
  const schema = stopped
    ? OUTCOME_SCHEMAS.review
    : schemaOfStep(step, fallback);
  const role = options.role === "general" ? "general" : outputRoleOf(step);
  const name: OutputKindName = stopped
    ? "settler"
    : role === "implement" && !outcomeSchemaTakes(schema, "changeSummary")
      ? "general"
      : role;
  const summarizesChanges =
    !stopped &&
    (name === "implement" || name === "review" || name === "adjudication");
  const roleOptions = ROLE_OPTIONS[name];
  return makeTaskKind(name, schema, {
    ...roleOptions,
    summarizesChanges,
    ...(stopped ? { label: "settler" } : {}),
  });
}

/**
 * Launch-accounting classification from an outcome alone: metrics and
 * history records do not always know the flow step that produced it.
 */
export function outcomeLaunchKind(
  outcome: Outcome | undefined,
): LaunchKind | undefined {
  if (reviewOutput.requestsChanges(outcome)) return "change-request";
  if (qaOutput.requestsChanges(outcome)) return "qa-finding";
  return implementOutput.launchKind(outcome);
}

/** Render a task ending or status as the short display label park evidence uses. */
export function outcomeDecisionLabel(
  outcome: Pick<Outcome, "verdict" | "ending" | "status"> | undefined,
): string | undefined {
  if (!outcome) return undefined;
  if (outcome.verdict !== undefined) return outcome.verdict;
  if (outcome.ending !== undefined) {
    return outcome.ending.ending === "no-commit"
      ? outcome.ending.why
      : outcome.ending.ending;
  }
  return outcome.status;
}

/** Build a finish/already-done cause for a decision that ended the task. */
export function decisionCause(
  kind: OutputKind,
  output: Outcome | undefined,
  decision: Extract<Decision, { kind: "end" }>,
): Cause {
  return (
    kind.endCause(output) ??
    makeCause(
      decision.why === "failed" ? "failed" : decision.why,
      output?.summary ?? "no summary",
    )
  );
}
