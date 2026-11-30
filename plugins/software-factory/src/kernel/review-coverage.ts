/**
 * Coverage of the architect's adjudications against the adversarial reviews
 * the flow ran before it. The review files are the source: every review the
 * flow names must point from the pack at a file with a `## Findings` section,
 * and the architect answers every number that section lists, keyed by the
 * review's step id so two reviews can number from 1.
 */

import fs from "node:fs";
import path from "node:path";
import {
  REVIEW_STEP_IDS,
  type ArchitectureFlowStep,
  type Outcome,
  type ReviewStepId,
} from "./types.js";

/** The shape one review's `## Findings` section has. */
type ReviewFindings =
  | { kind: "missing" }
  | { kind: "empty" }
  | { kind: "none" }
  | { kind: "numbered"; numbers: number[] };

/** Where one review writes, and the pack section that points at it. */
interface ReviewDoc {
  /** The heading the review appends to the pack. */
  heading: string;
  /** The pointer label inside that heading. */
  pointer: string;
}

const REVIEW_DOCS: Readonly<Record<ReviewStepId, ReviewDoc>> = {
  statusreview: { heading: "## Status review", pointer: "status review" },
  codebasereview: { heading: "## Codebase review", pointer: "codebase review" },
};

/** Whether a flow step id is one of the adversarial reviews. */
function isReviewStep(id: string): id is ReviewStepId {
  return (REVIEW_STEP_IDS as readonly string[]).includes(id);
}

/** The review steps a flow runs before its architect, in flow order. */
function reviewStepsBeforeArchitect(
  steps: readonly ArchitectureFlowStep[],
): ReviewStepId[] {
  const reviews: ReviewStepId[] = [];
  for (const step of steps) {
    if (step.id === "architect") break;
    if (isReviewStep(step.id)) reviews.push(step.id);
  }
  return reviews;
}

/** The review file a pack's section points at, or undefined when it has none. */
function reviewPointer(pack: string, review: ReviewStepId): string | undefined {
  const doc = REVIEW_DOCS[review];
  const lines = pack.split(/\r?\n/);
  const heading = lines.findIndex((line) => line.trim() === doc.heading);
  if (heading < 0) return undefined;
  const pointer = new RegExp(`^- ${doc.pointer}: (.+?)(?: — |$)`);
  for (const line of lines.slice(heading + 1)) {
    const trimmed = line.trim();
    if (trimmed.startsWith("## ")) break;
    const match = pointer.exec(trimmed);
    if (match) return match[1]!.trim();
  }
  return undefined;
}

/** The numbered findings of one review file, its `none`, or what it lacks. */
function reviewFindings(text: string): ReviewFindings {
  const lines = text.split(/\r?\n/);
  const heading = lines.findIndex((line) =>
    /^## Findings\s*$/.test(line.trim()),
  );
  if (heading < 0) return { kind: "missing" };
  const body: string[] = [];
  for (const line of lines.slice(heading + 1)) {
    const trimmed = line.trim();
    if (trimmed.startsWith("## ")) break;
    body.push(trimmed);
  }
  const numbers = body
    .map((line) => /^(\d+)\.\s/.exec(line)?.[1])
    .filter((value): value is string => value !== undefined)
    .map(Number);
  if (numbers.length > 0) return { kind: "numbered", numbers };
  const content = body.filter((line) => line !== "");
  return content.length === 1 && /^none\b/i.test(content[0]!)
    ? { kind: "none" }
    : { kind: "empty" };
}

/** One review's expected finding numbers, or the problem that kept it out. */
function expectedFindings(
  review: ReviewStepId,
  file: string,
): { numbers?: readonly number[]; problem?: string } {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    return {
      problem: `${review}: the pack names ${file}, which does not exist`,
    };
  }
  const findings = reviewFindings(text);
  switch (findings.kind) {
    case "missing":
      return {
        problem: `${review}: ${file} has no ## Findings section; a review without numbered findings is itself a finding`,
      };
    case "empty":
      return {
        problem: `${review}: ${file} lists neither numbered findings nor none`,
      };
    case "none":
      return { numbers: [] };
    case "numbered": {
      const unique = new Set(findings.numbers);
      if (unique.size !== findings.numbers.length) {
        return {
          problem: `${review}: ${file} repeats a finding number; number its findings once from 1`,
        };
      }
      return { numbers: [...unique] };
    }
  }
}

/** One review's findings, read from the pointer the pack carries. */
function reviewNumbers(
  pack: string,
  goalDir: string,
  review: ReviewStepId,
): { numbers?: readonly number[]; problem?: string } {
  const doc = REVIEW_DOCS[review];
  const named = reviewPointer(pack, review);
  if (named === undefined) {
    return {
      problem: `${review}: the flow ran it but the pack has no "${doc.heading}" section pointing at its review file`,
    };
  }
  const file = path.isAbsolute(named) ? named : path.resolve(goalDir, named);
  return expectedFindings(review, file);
}

/** Every expected finding answered once, and no answer without one. */
function answerProblems(
  expected: ReadonlyMap<ReviewStepId, readonly number[]>,
  answers: Outcome["statusReviewAnswers"],
): string[] {
  const problems: string[] = [];
  const seen = new Set<string>();
  for (const answer of answers ?? []) {
    const key = `${answer.review}:${answer.finding}`;
    if (seen.has(key)) {
      problems.push(
        `statusReviewAnswers: ${answer.review} finding ${answer.finding} is answered twice`,
      );
    }
    seen.add(key);
    if (!(expected.get(answer.review) ?? []).includes(answer.finding)) {
      problems.push(
        `statusReviewAnswers: ${answer.review} has no numbered finding ${answer.finding}`,
      );
    }
  }
  for (const [review, numbers] of expected) {
    for (const number of numbers) {
      if (!seen.has(`${review}:${number}`)) {
        problems.push(
          `statusReviewAnswers: ${review} finding ${number} is unanswered`,
        );
      }
    }
  }
  return problems;
}

/**
 * The findings a completed architect outcome earns against the reviews its
 * flow ran. A flow without a review expects nothing; a review that delivered
 * no numbered-findings section is a finding even when no answer is due.
 */
export function reviewAnswerFindings(input: {
  packPath: string;
  goalDir: string;
  steps: readonly ArchitectureFlowStep[];
  outcome: Outcome;
}): string[] {
  if (input.outcome.status !== "done") return [];
  const reviews = reviewStepsBeforeArchitect(input.steps);
  if (reviews.length === 0) return [];
  let pack: string;
  try {
    pack = fs.readFileSync(input.packPath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    return reviews.map(
      (review) =>
        `${review}: the context pack ${input.packPath} does not exist`,
    );
  }
  const problems: string[] = [];
  const expected = new Map<ReviewStepId, readonly number[]>();
  for (const review of reviews) {
    const found = reviewNumbers(pack, input.goalDir, review);
    if (found.problem !== undefined) problems.push(found.problem);
    else if (found.numbers !== undefined) expected.set(review, found.numbers);
  }
  problems.push(...answerProblems(expected, input.outcome.statusReviewAnswers));
  return problems;
}
