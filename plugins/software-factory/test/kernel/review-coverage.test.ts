import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { removeTreeSync } from "../../src/core/fs-retry.js";
import { reviewAnswerFindings } from "../../src/kernel/review-coverage.js";
import type { ArchitectureFlowStep, Outcome } from "../../src/kernel/types.js";

/** Both reviews run before the architect, each numbering its findings from 1. */
const STEPS: ArchitectureFlowStep[] = [
  { id: "statusreview", prompt: "status-review", alias: "architect" },
  { id: "codebasereview", prompt: "codebase-review", alias: "architect" },
  { id: "architect" },
  { id: "pm" },
];

const STATUS = "# Status review\n\n## Findings\n\n1. a status claim\n";
const CODEBASE = "# Codebase review\n\n## Findings\n\n1. a code finding\n";

let root: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "review-coverage-"));
});

afterEach(() => {
  removeTreeSync(root);
});

/** A goal with one iteration's pack and the reviews it points at. */
function fixture(input: { status?: string; codebase?: string | null } = {}): {
  goalDir: string;
  packPath: string;
} {
  const goalDir = path.join(root, "goal");
  const iterationDir = path.join(goalDir, "iterations/3");
  fs.mkdirSync(iterationDir, { recursive: true });
  const statusFile = path.join(iterationDir, "status-review.md");
  fs.writeFileSync(statusFile, input.status ?? STATUS);
  const sections = [
    "## Status review",
    "",
    `- status review: ${statusFile} — one finding`,
    "",
  ];
  if (input.codebase !== null) {
    const codebaseFile = path.join(iterationDir, "codebase-review.md");
    fs.writeFileSync(codebaseFile, input.codebase ?? CODEBASE);
    sections.push(
      "## Codebase review",
      "",
      `- codebase review: ${codebaseFile} — one finding`,
      "",
    );
  }
  const packPath = path.join(iterationDir, "context-pack.md");
  fs.writeFileSync(packPath, sections.join("\n"));
  return { goalDir, packPath };
}

function outcome(
  answers: Outcome["statusReviewAnswers"],
  status: Outcome["status"] = "done",
): Outcome {
  return {
    status,
    summary: "planned",
    concerns: [],
    forward: [],
    ...(answers ? { statusReviewAnswers: answers } : {}),
  };
}

function answer(
  review: "statusreview" | "codebasereview",
  finding: number,
): NonNullable<Outcome["statusReviewAnswers"]>[number] {
  return { review, finding, adjudication: "upheld", answer: "checked" };
}

function findings(
  scope: ReturnType<typeof fixture>,
  answers: Outcome["statusReviewAnswers"],
  status: Outcome["status"] = "done",
): string[] {
  return reviewAnswerFindings({
    packPath: scope.packPath,
    goalDir: scope.goalDir,
    steps: STEPS,
    outcome: outcome(answers, status),
  });
}

describe("review answer coverage", () => {
  it("keys each review's numbering so both can start at 1", () => {
    const scope = fixture({
      status: "# Status review\n\n## Findings\n\n1. one\n2. two\n",
      codebase: "# Codebase review\n\n## Findings\n\n1. one\n2. two\n",
    });
    expect(
      findings(scope, [
        answer("statusreview", 1),
        answer("statusreview", 2),
        answer("codebasereview", 1),
        answer("codebasereview", 2),
      ]),
    ).toEqual([]);
    expect(
      findings(scope, [
        answer("statusreview", 1),
        answer("statusreview", 2),
        answer("codebasereview", 1),
      ]),
    ).toEqual(["statusReviewAnswers: codebasereview finding 2 is unanswered"]);
  });

  it("rejects a review with no numbered-findings section", () => {
    const scope = fixture({
      codebase: "# Codebase review\n\n## Checked\n\n- alpha\n",
    });
    const problems = findings(scope, [answer("statusreview", 1)]);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("has no ## Findings section");
  });

  it("rejects a review whose section the flow ran but the pack omits", () => {
    const scope = fixture({ codebase: null });
    expect(findings(scope, [answer("statusreview", 1)])).toEqual([
      'codebasereview: the flow ran it but the pack has no "## Codebase review" section pointing at its review file',
    ]);
  });

  it("rejects a Findings section that names neither numbers nor none", () => {
    const scope = fixture({ codebase: "# Codebase review\n\n## Findings\n\n" });
    const problems = findings(scope, [answer("statusreview", 1)]);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("lists neither numbered findings nor none");
  });

  it("needs no answer when a review reports none", () => {
    const scope = fixture({
      codebase: "# Codebase review\n\n## Findings\n\nnone\n",
    });
    expect(findings(scope, [answer("statusreview", 1)])).toEqual([]);
  });

  it("keeps a numbered finding whose continuation line starts with None", () => {
    const scope = fixture({
      codebase:
        "# Codebase review\n\n## Findings\n\n1. The claim is wrong.\n   None of the records shows the test it names.\n",
    });
    expect(findings(scope, [answer("statusreview", 1)])).toEqual([
      "statusReviewAnswers: codebasereview finding 1 is unanswered",
    ]);
  });

  it("rejects a duplicate answer and one no finding carries", () => {
    const scope = fixture();
    expect(
      findings(scope, [
        answer("statusreview", 1),
        answer("statusreview", 1),
        answer("codebasereview", 1),
        answer("codebasereview", 2),
      ]),
    ).toEqual([
      "statusReviewAnswers: statusreview finding 1 is answered twice",
      "statusReviewAnswers: codebasereview has no numbered finding 2",
    ]);
  });

  it("rejects a review that repeats a finding number", () => {
    const scope = fixture({
      codebase: "# Codebase review\n\n## Findings\n\n1. one\n1. two\n",
    });
    const problems = findings(scope, [answer("statusreview", 1)]);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("repeats a finding number");
  });

  it("leaves a blocked architect outcome unjudged", () => {
    const scope = fixture();
    expect(findings(scope, undefined, "blocked")).toEqual([]);
  });
});
