import fs from "node:fs";
import path from "node:path";
import {
  FakeHarness,
  type FakeTurnHandler,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import type { TurnRequest } from "../../src/harness/types.js";
import type { TmpRepo } from "../helpers/tmp-repo.js";
import { makeTmp, writeTmpFile } from "../helpers/tmp.js";
import { MANIFEST } from "../../scripts/plugin-manifest.js";
import { scriptKernelRoleFallbacks } from "../kernel/fake-defaults.js";
import { whenTurn } from "../kernel/s2-helpers.js";

/** What the fake architect saw in its pack on each iteration. */
export interface LaunchVisibility {
  assessmentInPack: Map<number, boolean>;
  statusReviewInPack: Map<number, boolean>;
  codebaseReviewInPack: Map<number, boolean>;
}

const PLAN = `# Milestone 1 — alpha

## alpha
Create alpha.txt.
Done when: alpha.txt exists.
`;

const ALPHA = `---
slug: alpha
title: Create alpha
kind: task
flow: implement-review
deps: []
scope: [alpha.txt]
source: Milestone 1 / alpha
---

Create alpha.txt.

Done when: alpha.txt exists.
`;

function outcome(value: Record<string, unknown> = {}) {
  return { status: "done", summary: "ok", concerns: [], forward: [], ...value };
}

/** A status review with one numbered finding, as its prompt asks for. */
const STATUS_REVIEW = `# Status review

## Checked

- the goal decision: \`records/\`

## Findings

1. the decision claims open work the records do not hold — \`records/\`

## Held

none
`;

/** A codebase review with one numbered finding, as its prompt asks for. */
const CODEBASE_REVIEW = `# Codebase review

## Checked

- alpha.txt: alpha added — \`checkout\`

## Findings

1. alpha.txt has no failure-path test — \`test/\`

## Held

none
`;

/** The numbered findings a review lists. */
function numberedFindings(review: string): number[] {
  return review
    .split("\n")
    .map((line) => /^(\d+)\.\s/.exec(line)?.[1])
    .filter((value): value is string => value !== undefined)
    .map(Number);
}

/** The review file a pack's review section names, when it carries one. */
function reviewOf(pack: string, label: string): string | undefined {
  return new RegExp(`^- ${label}: (.+?)(?: — |$)`, "m").exec(pack)?.[1]?.trim();
}

export function writeLaunchRepo(repo: TmpRepo): void {
  fs.writeFileSync(path.join(repo.dir, "README.md"), "# demo\n", "utf8");
  fs.writeFileSync(
    path.join(repo.dir, "INTENT.md"),
    "# Goal\n\n[[Alpha]] Create alpha.txt.\n",
    "utf8",
  );
  repo.writeFile(
    ".factory/repo.yaml",
    [
      "baseBranch: main",
      "artifactRoot: .factory/artifacts",
      "setup: []",
      "gates:",
      "  - id: readme",
      '    command: "test -f README.md"',
      "",
    ].join("\n"),
  );
  repo.writeFile(".factory/run.yaml", runYaml(repo));
}

/** The run layer for the fake harness: every alias the shipped flows name. */
function runYaml(repo: TmpRepo): string {
  const base = path.basename(repo.dir);
  return [
    "aliases:",
    "  architect: { harness: fake, model: fake-architect }",
    "  assess: { harness: fake, model: fake-assess }",
    "  pm: { harness: fake, model: fake-pm }",
    "  digest: { harness: fake, model: fake-digest }",
    "  intent: { harness: fake, model: fake-intent }",
    "  implementer: { harness: fake, model: fake-impl }",
    "  implementer-b: { harness: fake, model: fake-impl-b }",
    "  researcher: { harness: fake, model: fake-research }",
    "  reviewer: { harness: fake, model: fake-review }",
    "  qa: { harness: fake, model: fake-qa }",
    "  steward: { harness: fake, model: fake-steward }",
    "  plan-checker: { harness: fake, model: fake-check }",
    "  plan-reviewer: { harness: fake, model: fake-plan-review }",
    "  pack-preparer: { harness: fake, model: fake-pack-prep }",
    "limits: { iterations: 1 }",
    `worktreeRoot: ../${base}-wt`,
    `sessions: { dir: ../${base}-sessions, keepRuns: 2, retention: short }`,
    "",
  ].join("\n");
}

function iterationOf(req: TurnRequest): number {
  const record = path.basename(path.dirname(path.dirname(req.outcomePath!)));
  const match = /^\d+-i(\d+)/.exec(record);
  if (!match) throw new Error(`record directory has no iteration: ${record}`);
  return Number(match[1]);
}

export function packFile(goalDir: string, iteration: number): string {
  return path.join(goalDir, "iterations", String(iteration), "context-pack.md");
}

/** The front's classification and a placeholder pack, as a fresh goal needs. */
function frontTurn(goalDir: string): FakeTurnHandler {
  return (req, ctx) => {
    fs.writeFileSync(path.join(goalDir, "class.yaml"), "class: bigger\n");
    const pack = packFile(goalDir, 1);
    fs.mkdirSync(path.dirname(pack), { recursive: true });
    fs.writeFileSync(pack, "# FRONT PACK\n\n- alpha only\n");
    ctx.writeOutcome(outcome({ summary: "classified bigger" }));
    return fakeTurnResult(req);
  };
}

/**
 * The assess turn does what its prompt asks: it reads the status data and
 * assessment paths it is handed, writes the report, and returns the pack
 * section list. A wrong prompt or a missing status render fails the turn
 * instead of silently writing to a guessed path.
 */
function assessTurn(): FakeTurnHandler {
  return (req, ctx) => {
    if (!req.prompt.includes("You are the previous-run assessment")) {
      throw new Error("assess turn did not receive the assessment prompt");
    }
    if (!req.prompt.includes("packFullSections:")) {
      throw new Error(
        "assessment prompt does not ask for the pack section list",
      );
    }
    const data = /^- status data: `([^`]+)`/m.exec(req.prompt)?.[1];
    if (!data) throw new Error("assessment prompt names no status data");
    if (!fs.existsSync(data)) {
      throw new Error(
        `assessment prompt names a missing status data file: ${data}`,
      );
    }
    const status: unknown = JSON.parse(fs.readFileSync(data, "utf8"));
    if (
      typeof status !== "object" ||
      status === null ||
      !("tasks" in status) ||
      !Array.isArray(status.tasks)
    ) {
      throw new Error(`status data has no task array: ${data}`);
    }
    const assessment = /^- assessment: `([^`]+)`/m.exec(req.prompt)?.[1];
    if (!assessment) {
      throw new Error("assessment prompt names no assessment file");
    }
    fs.writeFileSync(
      assessment,
      "# Previous-run assessment\n\nFriction: none recorded.\n\n## Attention\n\n- alpha — iterations/1/summary.md\n",
    );
    ctx.writeOutcome(
      outcome({
        summary: "assessed the previous run",
        packFullSections: ["assessment"],
      }),
    );
    return fakeTurnResult(req);
  };
}

/**
 * A review turn does what its prompt asks: it reads the pack it is handed,
 * writes numbered findings beside it and points the pack at them.
 */
function adversarialReviewTurn(input: {
  step: string;
  prompt: string;
  mustInclude?: readonly string[];
  heading: string;
  label: string;
  file: string;
  text: string;
  summary: string;
}): FakeTurnHandler {
  return (req, ctx) => {
    if (!req.prompt.includes(input.prompt)) {
      throw new Error(`${input.step} turn did not receive its prompt`);
    }
    for (const phrase of input.mustInclude ?? []) {
      if (!req.prompt.includes(phrase)) {
        throw new Error(`${input.step} prompt lacks "${phrase}"`);
      }
    }
    if (req.session !== undefined) {
      throw new Error(`${input.step} resumed session ${req.session.id}`);
    }
    if (req.model.id !== "fake-architect") {
      throw new Error(
        `${input.step} ran on ${req.model.id}, not the architect`,
      );
    }
    const named = /^- Context pack: `([^`]+)`/m.exec(req.prompt);
    if (!named) throw new Error(`${input.step} prompt names no context pack`);
    const pack = named[1]!;
    if (!fs.existsSync(pack)) {
      throw new Error(`${input.step} prompt names a missing pack: ${pack}`);
    }
    const review = path.join(path.dirname(pack), input.file);
    fs.writeFileSync(review, input.text);
    fs.appendFileSync(
      pack,
      `\n${input.heading}\n\n- ${input.label}: ${review} — one finding\n`,
    );
    ctx.writeOutcome(outcome({ summary: input.summary }));
    return fakeTurnResult(req);
  };
}

/** The architect-owned delivery status the kernel requires: every slug still tbd. */
export function writeTbdDeliveryStatus(
  goalDir: string,
  slugs: Iterable<string>,
): void {
  const rows = [...slugs].map((slug) => `- ${slug} — tbd: not yet built\n`);
  fs.writeFileSync(path.join(goalDir, "delivery-status.md"), rows.join(""));
}

/** The architect reads the pack it was handed and adjudicates the reviews it holds. */
function architectTurn(
  goalDir: string,
  seen: LaunchVisibility,
  opts: { omit?: string } = {},
): FakeTurnHandler {
  return (req, ctx) => {
    const iteration = iterationOf(req);
    const pack = packFile(goalDir, iteration);
    const packText = fs.existsSync(pack) ? fs.readFileSync(pack, "utf8") : "";
    seen.assessmentInPack.set(
      iteration,
      packText.includes("Friction: none recorded."),
    );
    const reviews = [
      {
        review: "statusreview",
        label: "status review",
        adjudication: "upheld",
      },
      {
        review: "codebasereview",
        label: "codebase review",
        adjudication: "dismissed",
      },
    ] as const;
    const answers = reviews.flatMap((entry) => {
      const file = reviewOf(packText, entry.label);
      if (entry.review === "statusreview") {
        seen.statusReviewInPack.set(iteration, file !== undefined);
      } else {
        seen.codebaseReviewInPack.set(iteration, file !== undefined);
      }
      if (file === undefined || entry.review === opts.omit) return [];
      return numberedFindings(fs.readFileSync(file, "utf8")).map((finding) => ({
        review: entry.review,
        finding,
        adjudication: entry.adjudication,
        answer: `finding ${finding} checked against the records and the diff`,
      }));
    });
    // Each iteration edits the plan: a continue with a byte-identical plan is
    // the delivery failure the kernel repairs, not a successful turn.
    fs.writeFileSync(
      path.join(goalDir, "plan.md"),
      `${PLAN}\n<!-- iteration ${iteration} -->\n`,
    );
    writeTbdDeliveryStatus(goalDir, ["Alpha"]);
    ctx.writeOutcome(
      outcome({
        summary: `planned iteration ${iteration}`,
        decision: "continue",
        ...(answers.length > 0 ? { statusReviewAnswers: answers } : {}),
      }),
    );
    return fakeTurnResult(req);
  };
}

/** The PM files the one task; a relaunch re-files the same file harmlessly. */
function pmTurn(taskDir: string): FakeTurnHandler {
  return (req, ctx) => {
    fs.writeFileSync(path.join(taskDir, "alpha.md"), ALPHA);
    ctx.writeOutcome(outcome({ summary: "filed alpha" }));
    return fakeTurnResult(req);
  };
}

function implementTurn(): FakeTurnHandler {
  return (req, ctx) => {
    fs.writeFileSync(path.join(req.cwd!, "alpha.txt"), "alpha\n");
    ctx.writeOutcome(
      outcome({ summary: "alpha added", changeSummary: "alpha added" }),
    );
    return fakeTurnResult(req);
  };
}

function reviewTurn(): FakeTurnHandler {
  return (req, ctx) => {
    ctx.writeOutcome(
      outcome({
        summary: "alpha is correct",
        verdict: "approve",
        changeSummary: "alpha is correct",
      }),
    );
    return fakeTurnResult(req);
  };
}

/**
 * One launch's fake turns: the front, the assessment and the architect are
 * bound by step, so a launch that skips one cannot consume another's script.
 */
export function launchHarness(
  goalDir: string,
  taskDir: string,
  seen: LaunchVisibility,
): FakeHarness {
  const harness = new FakeHarness({ id: "fake" });
  harness.script(frontTurn(goalDir), { when: whenTurn({ step: "front" }) });
  harness.script(assessTurn(), { when: whenTurn({ step: "assess" }) });
  harness.script(
    adversarialReviewTurn({
      step: "statusreview",
      prompt: "adversarial status reviewer",
      heading: "## Status review",
      label: "status review",
      file: "status-review.md",
      text: STATUS_REVIEW,
      summary: "reviewed the status",
    }),
    { when: whenTurn({ step: "statusreview" }) },
  );
  harness.script(
    adversarialReviewTurn({
      step: "codebasereview",
      prompt: "adversarial codebase reviewer",
      mustInclude: [
        "net change",
        "interfaces",
        "edge cases",
        "ArchClean",
        "ArchCompact",
        "ArchTest",
        "goal-start",
      ],
      heading: "## Codebase review",
      label: "codebase review",
      file: "codebase-review.md",
      text: CODEBASE_REVIEW,
      summary: "reviewed the codebase",
    }),
    { when: whenTurn({ step: "codebasereview" }) },
  );
  // The odd iteration's first architect miss leaves one review finding
  // unanswered; the repair ask consumes the complete handler behind it.
  harness.script(architectTurn(goalDir, seen, { omit: "codebasereview" }), {
    when: whenTurn({ step: "architect" }),
  });
  harness.script(architectTurn(goalDir, seen), {
    when: whenTurn({ step: "architect" }),
  });
  harness.script(pmTurn(taskDir));
  harness.script(implementTurn());
  harness.script(reviewTurn());
  scriptKernelRoleFallbacks(harness);
  return harness;
}

/** The configured step ran on the relaunch, before the architect, with its file. */

const FIXTURE_SKILL =
  '---\nname: run-fixture\ndescription: Fixture install.\n---\n\n```bash fixture-install\nmkdir -p "$REPO/.factory/prompts"\ncp "$PLUGIN/config/process.yaml" "$REPO/.factory/process.yaml"\ncp "$PLUGIN/prompts/fixture.md" "$REPO/.factory/prompts/fixture.md"\n```\n';

/** A minimal plugin tree the install test owns: manifest, skill fence and install sources. */
export function fixturePlugin(): { dir: string; skillFile: string } {
  const fixtureDir = makeTmp("factory-self-improve-fixture-");
  writeTmpFile(
    fixtureDir,
    MANIFEST,
    JSON.stringify({ name: "fixture-plugin", skills: "./skills/" }),
  );
  writeTmpFile(fixtureDir, "skills/run/SKILL.md", FIXTURE_SKILL);
  writeTmpFile(fixtureDir, "config/process.yaml", "# fixture overlay\n");
  writeTmpFile(fixtureDir, "prompts/fixture.md", "# fixture prompt\n");
  return {
    dir: fixtureDir,
    skillFile: path.join(fixtureDir, "skills/run/SKILL.md"),
  };
}
