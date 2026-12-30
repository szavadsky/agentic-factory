/**
 * What the kernel reads from a step, in every leg. Config names an output by
 * its key in `OUTPUTS`; a new subclass is a kernel change, never a config edit.
 */
import type { z } from "zod";
import { validateExpectation } from "../../../../plugins/software-factory/src/kernel/outcome-expectation.js";
import {
  generalOutcomeSchema,
  OUTCOME_SCHEMAS,
} from "../../../../plugins/software-factory/src/kernel/outcome-schemas.js";
import { validatePlanCheck } from "../../../../plugins/software-factory/src/kernel/plan-check-outcome.js";
import { validatePlanReviewDelivery } from "../../../../plugins/software-factory/src/kernel/plan-review-interface.js";
import { qaReportOf } from "../../../../plugins/software-factory/src/kernel/qa.js";
import type { Outcome } from "../../../../plugins/software-factory/src/kernel/types.js";

/** The only things a step can tell its flow. `end` carries the reason in one word. */
export type Decision =
  | { kind: "pass"; findings?: boolean }
  | { kind: "changes" }
  | { kind: "end"; why: string };

/** What the kernel knows about the turn whose delivery it checks. */
export interface Turn {
  lastCall?: boolean;
  /** Required files the turn did not leave. */
  missing?: readonly string[];
  /** Texts of the active plans. */
  plans?: readonly string[];
}

export abstract class Output {
  /** The step reads the tree, so the gates run before it. */
  readonly gated: boolean = false;
  /** The step may ask an earlier one for changes. */
  readonly judges: boolean = false;
  /** The product is a change of the tree: a turn without one has to say why. */
  readonly edits: boolean = false;
  /** The step may report findings for a later step with `when: findings`. */
  readonly reports: boolean = false;

  constructor(readonly schema: z.ZodType<Outcome> = generalOutcomeSchema) {}

  /** What is wrong with a delivery, in every leg: the runner asks again with these lines. */
  check(raw: unknown, turn: Turn = {}): string[] {
    const missing = (turn.missing ?? []).map((f) => `file ${f} is missing`);
    const parsed = this.schema.safeParse(raw);
    if (!parsed.success)
      return [
        ...missing,
        ...parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`),
      ];
    const problems = [...missing, ...this.problems(parsed.data, turn)];
    if (turn.lastCall && this.decide(parsed.data).kind === "changes")
      problems.push("this is the last call: accept or end, ask no changes");
    return problems;
  }

  /** What only this output can get wrong. */
  protected problems(_outcome: Outcome, _turn: Turn): string[] {
    return [];
  }

  abstract decide(outcome: Outcome): Decision;
}

/** Task leg: any task agent may end the task; otherwise its own answer decides. */
class WorkOutput extends Output {
  decide(outcome: Outcome): Decision {
    const ending = outcome.ending;
    if (ending?.ending === "no-commit") return { kind: "end", why: ending.why };
    if (ending?.ending === "do-not-integrate")
      return { kind: "end", why: ending.ending };
    return this.answer(outcome);
  }

  protected answer(_outcome: Outcome): Decision {
    return { kind: "pass" };
  }
}

class ChangeOutput extends WorkOutput {
  override readonly edits: boolean = true;
}

/** Several reviewers report; a later checker decides. */
class FindingsOutput extends WorkOutput {
  override readonly gated: boolean = true;
  override readonly reports: boolean = true;

  protected override answer(outcome: Outcome): Decision {
    return { kind: "pass", findings: (outcome.findings ?? []).length > 0 };
  }
}

class VerdictOutput extends WorkOutput {
  override readonly gated: boolean = true;
  override readonly judges: boolean = true;

  protected override answer(outcome: Outcome): Decision {
    return { kind: this.accepts(outcome) ? "pass" : "changes" };
  }

  protected override problems(outcome: Outcome): string[] {
    return validateExpectation(outcome, "review", { taskStep: true });
  }

  protected accepts(outcome: Outcome): boolean {
    return outcome.verdict === "approve";
  }
}

class QaOutput extends VerdictOutput {
  protected override problems(outcome: Outcome): string[] {
    return validateExpectation(outcome, "qa", { taskStep: true });
  }

  protected override accepts(outcome: Outcome): boolean {
    return qaReportOf(outcome)?.verdict === "accept";
  }
}

/** Architecture and plan legs: a turn, or a kernel step's record, that is done or blocked. */
class StatusOutput extends Output {
  decide(outcome: Outcome): Decision {
    const done = outcome.status === "done";
    return done ? this.answer(outcome) : { kind: "end", why: "blocked" };
  }

  protected answer(_outcome: Outcome): Decision {
    return { kind: "pass" };
  }
}

/** The second opinion on a plan: advice for the plan's author, no verdict. */
class OpinionOutput extends StatusOutput {
  override readonly reports: boolean = true;

  protected override problems(outcome: Outcome): string[] {
    return validatePlanReviewDelivery(outcome);
  }

  protected override answer({ planReview }: Outcome): Decision {
    const found = [
      ...(planReview?.technical ?? []),
      ...(planReview?.planNotes ?? []),
    ];
    return { kind: "pass", findings: found.length > 0 };
  }
}

/** The plan checker: complete, more work for the PM, or a question for the architect. */
class PlanCheckOutput extends StatusOutput {
  override readonly judges: boolean = true;

  protected override problems(outcome: Outcome, turn: Turn): string[] {
    return validatePlanCheck(turn.plans ?? [], outcome);
  }

  protected override answer({ planCheck }: Outcome): Decision {
    if (planCheck?.verdict === "architect")
      return { kind: "end", why: "architect" };
    return { kind: planCheck?.followUps.length ? "changes" : "pass" };
  }
}

export const OUTPUTS: Readonly<Record<string, Output>> = {
  implement: new ChangeOutput(OUTCOME_SCHEMAS.implement),
  report: new WorkOutput(OUTCOME_SCHEMAS.implement),
  findings: new FindingsOutput(OUTCOME_SCHEMAS.review),
  review: new VerdictOutput(OUTCOME_SCHEMAS.review),
  adjudication: new VerdictOutput(OUTCOME_SCHEMAS.adjudication),
  qa: new QaOutput(OUTCOME_SCHEMAS.qa),
  done: new StatusOutput(),
  pm: new StatusOutput(OUTCOME_SCHEMAS.pm),
  opinion: new OpinionOutput(OUTCOME_SCHEMAS["plan-review"]),
  "plan-check": new PlanCheckOutput(OUTCOME_SCHEMAS["plan-checker"]),
};
