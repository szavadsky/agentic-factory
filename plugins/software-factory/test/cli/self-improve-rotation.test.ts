import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import yaml from "yaml";
import { type CliDeps, dispatch } from "../../src/cli/dispatch.js";
import { loadConfigs, resolveGoalPaths } from "../../src/kernel/config.js";
import { PACK_PREP_STEP } from "../../src/kernel/pack-prep.js";
import { testPriceSource } from "../helpers/price-source.js";
import { createTmpRepo } from "../helpers/tmp-repo.js";
import { captured } from "./capture-helpers.js";
import type { LaunchVisibility } from "./self-improve-launch.js";
import {
  launchHarness,
  packFile,
  writeLaunchRepo,
} from "./self-improve-launch.js";

interface Started {
  dir: string;
  step: string;
  seq: number;
  iteration: number;
}

/** Every settled step's own start record, as the record store holds it. */
function readStarted(recordsDir: string): Started[] {
  return fs
    .readdirSync(recordsDir)
    .sort()
    .flatMap((name) => {
      const file = path.join(recordsDir, name, "started.yaml");
      if (!fs.existsSync(file)) return [];
      const data = yaml.parse(fs.readFileSync(file, "utf8")) as {
        step?: unknown;
        seq?: unknown;
        iteration?: unknown;
      };
      if (typeof data.step !== "string" || typeof data.seq !== "number") {
        throw new Error(`${file}: no step or sequence`);
      }
      return [
        {
          dir: name,
          step: data.step,
          seq: data.seq,
          iteration: typeof data.iteration === "number" ? data.iteration : 0,
        },
      ];
    });
}

function flowRotationTest(): void {
  it("rotates the flows by iteration parity and adjudicates the odd review", async () =>
    runsRotatingFlows());
}

/** Test-owned process architecture and fixture prompts replacing the plugin. */
function writeSelfImproveOverlay(repo: ReturnType<typeof createTmpRepo>): void {
  const factoryDir = path.join(repo.dir, ".factory");
  fs.mkdirSync(factoryDir, { recursive: true });
  fs.writeFileSync(
    path.join(factoryDir, "process.yaml"),
    `recordsGrant: [assess, digest]
architecture:
  flows:
    - when: [initial]
      steps:
        - { id: codereview, prompt: fixture-review-code, alias: architect }
        - { id: deliveryreview, prompt: fixture-review-delivery, alias: architect }
        - id: architect
        - id: planreview
        - id: pm
    - when: [concerns, iteration-done, steer, relaunch]
      parity: even
      steps:
        - { id: assess, prompt: fixture-assess, alias: assess, deliverable: "previous-run assessment and pack section list", preparesPack: true }
        - { id: codereview, prompt: fixture-review-code, alias: architect }
        - { id: deliveryreview, prompt: fixture-review-delivery, alias: architect }
        - id: architect
        - id: planreview
        - id: pm
    - when: [concerns, iteration-done, steer, relaunch]
      parity: odd
      steps:
        - { id: assess, prompt: fixture-assess, alias: assess, deliverable: "previous-run assessment and pack section list", preparesPack: true }
        - { id: statusreview, prompt: fixture-status-review, alias: architect, deliverable: "adversarial status review" }
        - { id: codebasereview, prompt: fixture-codebase-review, alias: architect, deliverable: "adversarial codebase review" }
        - { id: deliveryreview, prompt: fixture-review-delivery, alias: architect }
        - id: architect
        - id: planreview
        - id: pm
`,
  );
  const promptsDir = path.join(repo.dir, ".factory/prompts/top/initial");
  fs.mkdirSync(promptsDir, { recursive: true });
  for (const name of [
    "fixture-review-code",
    "fixture-review-delivery",
    "fixture-assess",
    "fixture-status-review",
    "fixture-codebase-review",
  ]) {
    fs.writeFileSync(
      path.join(promptsDir, `${name}.md`),
      `Fixture prompt: ${name}\n\n{% comment -%}definitions{%- endcomment -%}\n\n{% comment -%}enddefinitions{%- endcomment -%}\n`,
    );
  }
}

/**
 * Three bounded launches: the initial consult, then one iteration of each
 * parity flow, so the scenario shows the even flow without the adversarial
 * review and the odd flow with it.
 */
async function runsRotatingFlows(): Promise<void> {
  const repo = createTmpRepo();
  const goalDir = path.join(repo.dir, ".factory/artifacts/demo");
  const taskDir = path.join(goalDir, "tasks");
  const seen: LaunchVisibility = {
    assessmentInPack: new Map(),
    statusReviewInPack: new Map(),
    codebaseReviewInPack: new Map(),
  };
  try {
    writeLaunchRepo(repo);
    writeSelfImproveOverlay(repo);
    const init = await captured(() =>
      dispatch([
        "init",
        "--repo",
        repo.dir,
        "--goal",
        "demo",
        "--intent",
        path.join(repo.dir, "INTENT.md"),
      ]),
    );
    expect(init.code, init.out).toBe(0);
    const args = [
      "run",
      "--repo",
      repo.dir,
      "--goal",
      "demo",
      "--run-config",
      path.join(repo.dir, ".factory/run.yaml"),
      "--iterations",
      "1",
    ];
    const deps = (): CliDeps => ({
      harnesses: { fake: launchHarness(goalDir, taskDir, seen) },
      priceSource: testPriceSource(repo.dir),
    });
    for (const launch of [1, 2, 3]) {
      const result = await captured(() => dispatch(args, deps()));
      expect(result.code, `launch ${launch}: ${result.out}`).toBe(3);
    }
    const recordsDir = resolveGoalPaths(
      loadConfigs(repo.dir),
      repo.dir,
      "demo",
    ).recordsDir;
    assertAssessmentTurn(goalDir, recordsDir, seen);
    assertFlowRotation(goalDir, recordsDir, seen);
  } finally {
    repo.cleanup();
  }
}

describe("self-improve flows", () => {
  flowRotationTest();
});

/** The configured flow steps one iteration settled, in record order. */
function flowSteps(started: Started[], iteration: number): string[] {
  const flow = new Set([
    "assess",
    "statusreview",
    "codebasereview",
    "architect",
    "planreview",
    "pm",
  ]);
  return started
    .filter((record) => record.iteration === iteration && flow.has(record.step))
    .sort((a, b) => a.seq - b.seq)
    .map((record) => record.step);
}

function architectOf(started: Started[], iteration: number): Started {
  const architect = started.find(
    (record) => record.step === "architect" && record.iteration === iteration,
  );
  if (architect === undefined) {
    throw new Error(`iteration ${iteration} has no architect record`);
  }
  return architect;
}

function recordedOutcome(recordsDir: string, record: Started): unknown {
  return yaml.parse(
    fs.readFileSync(
      path.join(recordsDir, record.dir, "outcome", `${record.step}.yaml`),
      "utf8",
    ),
  );
}

function recordedEnd(recordsDir: string, record: Started): unknown {
  return yaml.parse(
    fs.readFileSync(path.join(recordsDir, record.dir, "end.yaml"), "utf8"),
  );
}

/** Every post-initial consult assesses; the first has no previous run. */
function assertAssessmentTurn(
  goalDir: string,
  recordsDir: string,
  seen: LaunchVisibility,
): void {
  const started = readStarted(recordsDir);
  // The assessor is the flow's pack preparer, so no separate step runs.
  expect(started.some((record) => record.step === PACK_PREP_STEP)).toBe(false);
  const assessments = started.filter((record) => record.step === "assess");
  expect(assessments.map((record) => record.iteration)).toEqual([2, 3]);
  expect(assessments[0]!.seq).toBeLessThan(architectOf(started, 2).seq);
  expect(assessments[1]!.seq).toBeLessThan(architectOf(started, 3).seq);
  expect(seen.assessmentInPack.get(1)).toBe(false);
  expect(seen.assessmentInPack.get(2)).toBe(true);
  expect(seen.assessmentInPack.get(3)).toBe(true);
  for (const iteration of [2, 3]) {
    const assessment = path.join(
      goalDir,
      `iterations/${iteration}/assessment.md`,
    );
    const pack = fs.readFileSync(packFile(goalDir, iteration), "utf8");
    const data = path.join(
      goalDir,
      `iterations/${iteration}/context-data.json`,
    );
    expect(fs.readFileSync(assessment, "utf8")).toContain(
      "Previous-run assessment",
    );
    expect(pack).toContain(`- assessment: ${assessment}`);
    expect(pack).toContain("Friction: none recorded.");
    expect(pack).not.toContain("(#assessment)");
    // The assessor's list collapses every section it did not name.
    expect(pack).toContain(`- full: ${data} (#tasks)`);
  }
  const recorded = recordedOutcome(recordsDir, assessments[0]!) as {
    summary?: string;
    packFullSections?: string[];
  };
  expect(recorded.summary).toContain("assessed the previous run");
  expect(recorded.packFullSections).toEqual(["assessment"]);
}

/**
 * The initial flow runs alone; the even iteration keeps the architect's status
 * ownership; the odd iteration runs both adversarial reviews and the architect
 * answers every number they delivered, repairing a missed answer.
 */
function assertFlowRotation(
  goalDir: string,
  recordsDir: string,
  seen: LaunchVisibility,
): void {
  const started = readStarted(recordsDir);
  const initial = flowSteps(started, 1);
  expect(initial).toContain("architect");
  expect(initial).not.toContain("assess");
  expect(initial).not.toContain("statusreview");
  expect(initial).not.toContain("codebasereview");

  const even = flowSteps(started, 2);
  expect(even).toContain("assess");
  expect(even).not.toContain("statusreview");
  expect(even).not.toContain("codebasereview");

  const odd = flowSteps(started, 3);
  const order = ["assess", "statusreview", "codebasereview", "architect"];
  expect(odd.filter((step) => order.includes(step))).toEqual(order);
  expect(odd.indexOf("codebasereview")).toBeLessThan(odd.indexOf("architect"));

  expect(seen.statusReviewInPack.get(2)).toBe(false);
  expect(seen.codebaseReviewInPack.get(2)).toBe(false);
  expect(seen.statusReviewInPack.get(3)).toBe(true);
  expect(seen.codebaseReviewInPack.get(3)).toBe(true);

  const findingsOf = (file: string): number[] =>
    fs
      .readFileSync(file, "utf8")
      .split("\n")
      .filter((line) => /^\d+\.\s/.test(line))
      .map((line) => Number(/^(\d+)\./.exec(line)![1]));
  const statusReview = path.join(goalDir, "iterations/3/status-review.md");
  const codebaseReview = path.join(goalDir, "iterations/3/codebase-review.md");
  expect(findingsOf(statusReview)).toEqual([1]);
  expect(findingsOf(codebaseReview)).toEqual([1]);
  const pack = fs.readFileSync(packFile(goalDir, 3), "utf8");
  expect(pack).toContain(`- status review: ${statusReview}`);
  expect(pack).toContain(`- codebase review: ${codebaseReview}`);

  const answers = (
    recordedOutcome(recordsDir, architectOf(started, 3)) as {
      statusReviewAnswers?: {
        review: string;
        finding: number;
        adjudication: string;
        answer: string;
      }[];
    }
  ).statusReviewAnswers;
  expect(answers).toEqual([
    {
      review: "statusreview",
      finding: 1,
      adjudication: "upheld",
      answer: expect.any(String),
    },
    {
      review: "codebasereview",
      finding: 1,
      adjudication: "dismissed",
      answer: expect.any(String),
    },
  ]);
  const end = recordedEnd(recordsDir, architectOf(started, 3)) as {
    repairFindings?: string[];
    repairFindingsResolved?: boolean;
  };
  expect(end.repairFindings?.join("\n")).toContain(
    "codebasereview finding 1 is unanswered",
  );
  expect(end.repairFindingsResolved).toBe(true);
  expect(
    (
      recordedOutcome(recordsDir, architectOf(started, 2)) as Record<
        string,
        unknown
      >
    ).statusReviewAnswers,
  ).toBeUndefined();
}
