import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import yaml from "yaml";
import { flowPromptFindings } from "../../src/cli/commands/validate-prompt-findings.js";
import { schemaFindings } from "../../src/cli/commands/validate-files.js";
import { type CliDeps, dispatch } from "../../src/cli/dispatch.js";
import {
  asLaunchTarget,
  loadConfigs,
  loadProcessConfig,
  processOverrideSchema,
  resolveGoalPaths,
} from "../../src/kernel/config.js";
import { requiredAliases } from "../../src/kernel/preflight/checks.js";
import { architectureFlowForReason } from "../../src/kernel/architect-flow.js";
import { loadPrompts } from "../../src/kernel/prompts.js";
import { PACK_PREP_STEP } from "../../src/kernel/pack-prep.js";
import type { ArchitectureFlow } from "../../src/kernel/types.js";
import {
  MANIFEST,
  pluginManifestProblems,
} from "../../scripts/plugin-manifest.js";
import { testPriceSource } from "../helpers/price-source.js";
import { treeFile } from "../helpers/run-configs.js";
import { createTmpRepo } from "../helpers/tmp-repo.js";
import { captured } from "./capture-helpers.js";
import type { LaunchVisibility } from "./self-improve-launch.js";
import {
  launchHarness,
  packFile,
  writeLaunchRepo,
} from "./self-improve-launch.js";

/**
 * The plugin is a tree file, not a package file: the gate exports the package
 * alone and names the tree in FACTORY_TREE_ROOT, which is where the plugin sits.
 */
function pluginDir(): string {
  const dir = treeFile("plugins/self-improve");
  if (dir === undefined) throw new Error("tree carries no self-improve plugin");
  return dir;
}

const PLUGIN_DIR = pluginDir();
const SKILL_DIR = path.join(PLUGIN_DIR, "skills/run-self-improve");
const SKILL_FILE = path.join(SKILL_DIR, "SKILL.md");
const MANIFEST_FILE = path.join(PLUGIN_DIR, MANIFEST);

/** A fence's non-empty body lines, as the install test executes them. */
function fence(text: string, tag: string): string[] {
  const block = new RegExp("```" + tag + "\\n([\\s\\S]*?)\\n```").exec(text);
  if (!block) throw new Error(`skill has no ${tag} fence`);
  return block[1]!
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("#"));
}

function skillText(): string {
  return fs.readFileSync(SKILL_FILE, "utf8");
}

/**
 * Runs the skill's own install fence against a repo: the plugin's process
 * overlay and prompt land where the kernel loads them, so the test installs
 * exactly what the runbook tells an operator to copy.
 */
function installPlugin(repoDir: string): void {
  for (const line of fence(skillText(), "bash self-improve-install")) {
    const result = spawnSync("bash", ["-c", line], {
      cwd: PLUGIN_DIR,
      env: { ...process.env, PLUGIN: PLUGIN_DIR, REPO: repoDir },
      encoding: "utf8",
    });
    expect(`${line}: ${result.stderr}`).toBe(`${line}: `);
    expect(result.status).toBe(0);
  }
}

function stepIds(flow: ArchitectureFlow): string[] {
  return flow.steps.map((step) => step.id);
}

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

function installTest(): void {
  it("installs as a plugin manifest that leaves the flow to its skill", () => {
    expect(pluginManifestProblems(PLUGIN_DIR)).toEqual([]);
    const manifest = JSON.parse(fs.readFileSync(MANIFEST_FILE, "utf8"));
    expect(manifest.name).toBe("self-improve");
    expect(manifest.skills).toBe("./skills/");
    expect(fs.existsSync(SKILL_FILE)).toBe(true);
    for (const field of ["commands", "hooks", "mcpServers"]) {
      expect(manifest).not.toHaveProperty(field);
    }
  });
}

const OPERATOR_SURFACES: ReadonlyArray<{ label: string; pattern: RegExp }> = [
  { label: "role", pattern: /role/i },
  { label: "install", pattern: /install/i },
  { label: "stages", pattern: /stages/i },
  { label: "iteration", pattern: /iteration/i },
  { label: "triage", pattern: /triage/i },
  { label: "steers", pattern: /steers/i },
  { label: "recovery", pattern: /recovery/i },
  { label: "launches", pattern: /launches/i },
  { label: "pitfalls", pattern: /pitfalls/i },
];

/** Every one of the campaign's operator surfaces has a section of its own. */
function surfaceTest(): void {
  it("carries every operator surface of the campaign in the skill", () => {
    const skill = skillText();
    const sections = skill
      .split("\n")
      .filter((line) => line.startsWith("## "))
      .map((line) => line.slice(3).trim());
    expect(sections.length).toBeGreaterThan(0);
    for (const surface of OPERATOR_SURFACES) {
      expect(
        sections.some((section) => surface.pattern.test(section)),
        `${surface.label} has no section`,
      ).toBe(true);
    }
    // The skill names the files it ships, so a reader can wire them in.
    for (const file of [
      "config/process.yaml",
      "prompts/assess-run.md",
      "prompts/status-review.md",
      "prompts/codebase-review.md",
    ]) {
      expect(skill).toContain(file);
      expect(fs.existsSync(path.join(PLUGIN_DIR, file))).toBe(true);
    }
    expect(skill).toContain("assess-run");
  });
}

/** The overlay is valid, every step's prompt resolves, and the reasons differ. */
function overlayTest(): void {
  it("ships a process overlay whose flows validate and resolve", () => {
    const repo = createTmpRepo();
    try {
      installPlugin(repo.dir);
      const processFile = path.join(repo.dir, ".factory/process.yaml");
      const text = fs.readFileSync(processFile, "utf8");
      expect(schemaFindings(text, processFile, processOverrideSchema)).toEqual(
        [],
      );
      const process = loadProcessConfig(repo.dir);
      expect(flowPromptFindings(process, processFile, repo.dir)).toEqual([]);
      expect(requiredAliases(process).has("assess")).toBe(true);
      const evenAssess = architectureFlowForReason(
        process,
        "iteration-done",
        2,
      ).steps.find((step) => step.id === "assess");
      expect(evenAssess).toMatchObject({ preparesPack: true });
      expect(stepIds(architectureFlowForReason(process, "initial", 1))).toEqual(
        ["architect", "planreview", "pm"],
      );
      for (const reason of [
        "concerns",
        "iteration-done",
        "steer",
        "relaunch",
      ] as const) {
        expect(stepIds(architectureFlowForReason(process, reason, 2))).toEqual([
          "assess",
          "architect",
          "codereview",
          "planreview",
          "pm",
        ]);
        const odd = architectureFlowForReason(process, reason, 3);
        expect(stepIds(odd)).toEqual([
          "assess",
          "statusreview",
          "codebasereview",
          "architect",
          "planreview",
          "pm",
        ]);
        expect(
          odd.steps.find((step) => step.id === "statusreview"),
        ).toMatchObject({ prompt: "status-review", alias: "architect" });
        expect(
          odd.steps.find((step) => step.id === "codebasereview"),
        ).toMatchObject({ prompt: "codebase-review", alias: "architect" });
      }
    } finally {
      repo.cleanup();
    }
  });
}

function authorPromptTest(): void {
  it("renders the implementer's assignment in the adjudicator and both reviewers", () => {
    const repo = createTmpRepo();
    try {
      installPlugin(repo.dir);
      const { process, run, repo: repoConfig } = loadConfigs(repo.dir);
      const library = loadPrompts(process, asLaunchTarget(repo.dir), {
        aliases: run.aliases,
        run,
        repo: repoConfig,
      });
      for (const name of ["adjudicator", "status-review", "codebase-review"]) {
        const vars = library.placeholders(name).map((k) => [k, `x ${k}`]);
        const text = library.render(name, Object.fromEntries(vars));
        expect(text, name).toContain("The task file is the assignment:");
        expect(text.match(/^## Outcome$/gm), name).toHaveLength(1);
      }
    } finally {
      repo.cleanup();
    }
  });
}

function flowRotationTest(): void {
  it(
    "rotates the flows by iteration parity and adjudicates the odd review",
    async () => runsRotatingFlows(),
    150_000,
  );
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
    installPlugin(repo.dir);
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

describe("self-improve plugin", () => {
  installTest();
  surfaceTest();
});

describe("self-improve flows", () => {
  overlayTest(), authorPromptTest(), flowRotationTest();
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
    fs.readFileSync(path.join(recordsDir, record.dir, "outcome.yaml"), "utf8"),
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
