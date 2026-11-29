/**
 * The self-improve plugin's saga live-proof fixture: the shipped multi-epic
 * intent and its two config overlays prepare and validate as the runbook says,
 * and a fake-harness launch of the fixture reaches hierarchy depth 2 — one
 * subarchitect consult per layer the intent names.
 */
import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import yaml from "yaml";
import { dispatch } from "../../src/cli/dispatch.js";
import {
  FakeHarness,
  type FakeTurnHandler,
  fakeTurnIdentity,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { loadProcessConfig } from "../../src/kernel/config.js";
import type { StepRecord } from "../../src/kernel/types.js";
import { testPriceSource } from "../helpers/price-source.js";
import { treeFile } from "../helpers/run-configs.js";
import { createTmpRepo, type TmpRepo } from "../helpers/tmp-repo.js";
import { outcome, pmScopeOf } from "../kernel/e2e-helpers.js";
import { scriptKernelRoleFallbacks } from "../kernel/fake-defaults.js";

interface FixtureFiles {
  dir: string;
  intent: string;
  process: string;
  repo: string;
}

/** The fixture the plugin ships: the goal intent and the two config layers. */
function fixtureFiles(): FixtureFiles {
  const dir = treeFile("plugins/self-improve/fixtures/saga");
  if (dir === undefined) throw new Error("tree carries no saga fixture");
  return {
    dir,
    intent: path.join(dir, "intent.md"),
    process: path.join(dir, "process.yaml"),
    repo: path.join(dir, "repo.yaml"),
  };
}

const FIXTURE = fixtureFiles();

/** The layers the fixture intent names, from its `### <layer>` headings. */
function layersOf(intent: string): string[] {
  return intent.split("\n").flatMap((line) => {
    const layer = /^### ([a-z][a-z0-9-]*)$/.exec(line.trim())?.[1];
    return layer === undefined ? [] : [layer];
  });
}

/**
 * Each layer's `[[Slug]]` annotation: the key its architect intent-status
 * entry must carry. One slug per layer; the kernel rejects an unknown slug, so
 * a fixture without annotations cannot pass the architect's own validation.
 */
function layerSlugs(
  intent: string,
  layers: readonly string[],
): Map<string, string> {
  const slugs = new Map<string, string>();
  let current: string | undefined;
  for (const line of intent.split("\n")) {
    const heading = /^###\s+([a-z][a-z0-9-]*)\s*$/.exec(line)?.[1];
    if (heading !== undefined) {
      current = layers.includes(heading) ? heading : undefined;
    } else if (/^##\s/.test(line)) {
      current = undefined;
    }
    if (current === undefined) continue;
    const slug = /\[\[([A-Za-z][A-Za-z0-9]*)\]\]/.exec(line)?.[1];
    if (slug === undefined) continue;
    if (slugs.has(current)) {
      throw new Error(
        `fixture layer "${current}" carries more than one [[Slug]]`,
      );
    }
    slugs.set(current, slug);
  }
  for (const layer of layers) {
    if (!slugs.has(layer)) {
      throw new Error(`fixture layer "${layer}" carries no [[Slug]]`);
    }
  }
  return slugs;
}

/**
 * The operator's run layer, stood in for: every alias the merged process
 * config requires resolves to one declared harness. The declared acpx route
 * makes the static validation see a registered harness without a live model;
 * the launch injects the fake under the same id.
 */
function proofRunYaml(repo: TmpRepo, dir: string): string {
  const aliases = [
    "architect",
    "assess",
    "pm",
    "digest",
    "intent",
    "implementer",
    "implementer-b",
    "researcher",
    "reviewer",
    "qa",
    "steward",
    "plan-checker",
    "plan-reviewer",
    "pack-preparer",
  ];
  return [
    "harnesses:",
    "  fake:",
    "    acpx:",
    `      agent: "${process.execPath} acp"`,
    "      raw: true\n      compact: true",
    "    compaction: { enabled: true }",
    "aliases:",
    ...aliases.map(
      (alias) => `  ${alias}: { harness: fake, model: fake-${alias} }`,
    ),
    "semaphores: [{ name: overall, max: 1 }]",
    "limits: { iterations: 1, overallSemaphore: overall }",
    `worktreeRoot: "${path.join(dir, "wt")}"`,
    `sessions: { dir: "${path.join(dir, "sessions")}", keepRuns: 2, retention: short }`,
    "",
  ].join("\n");
}

/** The runbook's scratch repo: README, the two config layers, nothing else. */
function proofRepo(): TmpRepo {
  const repo = createTmpRepo();
  repo.writeFile(".factory/repo.yaml", fs.readFileSync(FIXTURE.repo, "utf8"));
  repo.writeFile(
    ".factory/process.yaml",
    fs.readFileSync(FIXTURE.process, "utf8"),
  );
  repo.commit("saga live proof: repo and process layers");
  return repo;
}

interface RunLayer {
  file: string;
  cleanup(): void;
}

/** The runbook's `$RUN`: a live run layer outside the proof repository. */
function externalRunLayer(repo: TmpRepo): RunLayer {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "saga-run-"));
  const file = path.join(dir, "run.yaml");
  fs.writeFileSync(file, proofRunYaml(repo, dir), "utf8");
  return {
    file,
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

interface Captured {
  code: number;
  out: string;
}

/** Capture both streams: dispatch prints validation findings to stderr. */
async function captured(fn: () => Promise<number>): Promise<Captured> {
  const log = console.log;
  const error = console.error;
  const lines: string[] = [];
  console.log = (...args: unknown[]) => lines.push(args.map(String).join(" "));
  console.error = (...args: unknown[]) =>
    lines.push(args.map(String).join(" "));
  try {
    return { code: await fn(), out: lines.join("\n") };
  } finally {
    console.log = log;
    console.error = error;
  }
}

/** The architect register row per epic the top architect writes. */
function registerPlan(layers: readonly string[]): string {
  return [
    "# Milestone 1 — bookmarks",
    "",
    "## Architect register",
    "",
    ...layers.map(
      (layer) =>
        `- epic \`${layer}\` | architect \`subarchitect\` | plan \`epics/${layer}.md\` | scope \`src/${layer}/**\` | opened i1 | active`,
    ),
    "",
  ].join("\n");
}

/** An epic plan with one task the PM could file; no task files are written. */
function epicPlan(epic: string): string {
  return [
    `# Epic ${epic}`,
    "",
    "## Milestone 1",
    "",
    `- \`${epic}.build\` — implement the ${epic} layer.`,
    `  - done: the ${epic} layer's tests pass.`,
    "",
  ].join("\n");
}

/** The intent path a turn was handed. */
function intentPathOf(prompt: string): string {
  const named = /^- intent: `([^`]+)`/m.exec(prompt);
  if (!named?.[1]) throw new Error("turn prompt names no intent");
  return named[1];
}

/**
 * The top architect splits the intent's layers into one epic each: the
 * register is the proof the fixture's multi-epic intent reached the turn. It
 * reports every layer's slug in `intentStatus`, as the architect prompt says,
 * so the kernel's slug validation accepts the outcome without a repair.
 */
function topArchitect(goalDir: string): FakeTurnHandler {
  return (req, ctx) => {
    expect(req.prompt).toContain("## Architect register");
    const intent = fs.readFileSync(intentPathOf(req.prompt), "utf8");
    expect(intent).toContain("bookmarks manager");
    const layers = layersOf(intent);
    expect(layers.length).toBeGreaterThanOrEqual(2);
    const slugs = layerSlugs(intent, layers);
    fs.writeFileSync(path.join(goalDir, "plan.md"), registerPlan(layers));
    ctx.writeOutcome(
      outcome({
        summary: `split into ${layers.join(" and ")}`,
        decision: "continue",
        intentStatus: [...slugs].map(([section, slug]) => ({
          slug,
          section,
          status: "not-built",
        })),
      }),
    );
    return fakeTurnResult(req);
  };
}

/** Each epic's subarchitect writes its plan in the first iteration's direction pass. */
function epicArchitect(): FakeTurnHandler {
  return (req, ctx) => {
    const epic = /^- epic: `([^`]+)`/m.exec(req.prompt)?.[1];
    const plan = /^- plan: `([^`]+)`/m.exec(req.prompt)?.[1];
    if (epic === undefined || plan === undefined) {
      throw new Error("subarchitect prompt names no epic plan");
    }
    expect(req.prompt).toContain("- pass: `direction`");
    fs.mkdirSync(path.dirname(plan), { recursive: true });
    fs.writeFileSync(plan, epicPlan(epic));
    ctx.writeOutcome(
      outcome({ summary: `${epic} planned`, decision: "continue" }),
    );
    return fakeTurnResult(req);
  };
}

/** The fixture goal carries no goal-level task; every PM turn files none. */
function pmTurn(): FakeTurnHandler {
  return (req, ctx) => {
    expect(pmScopeOf(req)).toBeDefined();
    ctx.writeOutcome(outcome({ summary: `no tasks for ${pmScopeOf(req)}` }));
    return fakeTurnResult(req);
  };
}

function launchHarness(goalDir: string): FakeHarness {
  const harness = new FakeHarness({ id: "fake" });
  const step = (req: Parameters<FakeTurnHandler>[0]): string =>
    fakeTurnIdentity(req).step ?? "";
  harness.script(topArchitect(goalDir), {
    when: (req) => step(req) === "architect",
  });
  harness.script(epicArchitect(), {
    when: (req) => step(req) === "subarchitect",
    fallback: true,
  });
  harness.script(pmTurn(), {
    when: (req) => step(req) === "pm",
    fallback: true,
  });
  scriptKernelRoleFallbacks(harness);
  return harness;
}

/**
 * The runbook's steps 3 and 4, minus the live model: prepare the scratch repo,
 * init the fixture intent, validate both config layers with an explicit run
 * layer, and dry-run the prompts. Every command the runbook gives is asserted
 * clean, so a missing alias or run layer fails here, not at the live launch.
 */
async function preparesAndValidatesFixture(): Promise<void> {
  const repo = proofRepo();
  const run = externalRunLayer(repo);
  try {
    const intent = fs.readFileSync(FIXTURE.intent, "utf8");
    const layers = layersOf(intent);
    expect(layers.length).toBeGreaterThanOrEqual(2);
    expect(layerSlugs(intent, layers).size).toBe(layers.length);
    const init = await captured(() =>
      dispatch([
        "init",
        "--repo",
        repo.dir,
        "--goal",
        "bookmarks",
        "--intent",
        FIXTURE.intent,
      ]),
    );
    expect(init.code, init.out).toBe(0);
    for (const file of [".factory/repo.yaml", ".factory/process.yaml"]) {
      const result = await captured(() =>
        dispatch([
          "validate",
          "--repo",
          repo.dir,
          "--run-config",
          run.file,
          path.join(repo.dir, file),
        ]),
      );
      expect(result.code, `${file}: ${result.out}`).toBe(0);
    }
    expect(loadProcessConfig(repo.dir).hierarchy?.depth).toBe(2);
    const rendered = path.join(repo.dir, ".factory/rendered");
    const prompts = await captured(() =>
      dispatch([
        "prompts",
        "--dry-run",
        "--repo",
        repo.dir,
        "--run-config",
        run.file,
        "--out",
        rendered,
      ]),
    );
    expect(prompts.code, prompts.out).toBe(0);
    expect(
      fs.readFileSync(path.join(rendered, "architect.md"), "utf8"),
    ).toContain("## Architect register");
    expect(fs.existsSync(path.join(rendered, "subarchitect.md"))).toBe(true);
  } finally {
    run.cleanup();
    repo.cleanup();
  }
}

/** One launch of the fixture intent reaches depth 2: a subarchitect per layer. */
async function runsFixtureAtDepthTwo(): Promise<void> {
  const repo = proofRepo();
  const run = externalRunLayer(repo);
  const goal = "bookmarks";
  const goalDir = path.join(repo.dir, `.factory/artifacts/${goal}`);
  try {
    const layers = layersOf(fs.readFileSync(FIXTURE.intent, "utf8"));
    const slugs = layerSlugs(fs.readFileSync(FIXTURE.intent, "utf8"), layers);
    const init = await captured(() =>
      dispatch([
        "init",
        "--repo",
        repo.dir,
        "--goal",
        goal,
        "--intent",
        FIXTURE.intent,
      ]),
    );
    expect(init.code, init.out).toBe(0);
    // The front's product, as the fake launch tests supply it: the run under
    // test is the hierarchy, not the classifier.
    repo.writeFile(`.factory/artifacts/${goal}/class.yaml`, "class: bigger\n");
    const result = await captured(() =>
      dispatch(
        [
          "run",
          "--repo",
          repo.dir,
          "--goal",
          goal,
          "--iterations",
          "1",
          "--run-config",
          run.file,
        ],
        {
          harnesses: { fake: launchHarness(goalDir) },
          priceSource: testPriceSource(repo.dir),
        },
      ),
    );
    expect(result.code, result.out).toBe(3);
    const listed = await captured(() =>
      dispatch([
        "records",
        "--repo",
        repo.dir,
        "--goal",
        goal,
        "--run-config",
        run.file,
      ]),
    );
    expect(listed.code, listed.out).toBe(0);
    const records = yaml.parse(listed.out) as StepRecord[];
    const state = await captured(() =>
      dispatch([
        "status",
        "--repo",
        repo.dir,
        "--goal",
        goal,
        "--run-config",
        run.file,
      ]),
    );
    expect(state.code, state.out).toBe(0);
    expect(state.out).toContain("goal bookmarks: active (iteration 1)");
    const top = records.filter(
      (record) => record.step === "architect" && record.iteration === 1,
    );
    expect(top).toHaveLength(1);
    expect(top[0]?.architect).toBe("main");
    expect(top[0]?.repairFindings ?? []).toEqual([]);
    expect(
      top[0]?.outcome?.intentStatus?.map((entry) => entry.slug).sort(),
    ).toEqual([...slugs.values()].sort());
    const epics = records.filter((record) => record.step === "subarchitect");
    expect(epics.map((record) => record.architect).sort()).toEqual(
      [...layers].sort(),
    );
    expect(epics.every((record) => record.iteration === 1)).toBe(true);
    expect(epics.map((record) => record.outcome?.status)).toEqual(
      layers.map(() => "done"),
    );
    const plan = fs.readFileSync(path.join(goalDir, "plan.md"), "utf8");
    expect(plan).toContain("## Architect register");
    for (const layer of layers) {
      const row = `- epic \`${layer}\` | architect \`subarchitect\``;
      expect(plan).toContain(row);
      expect(fs.existsSync(path.join(goalDir, `epics/${layer}.md`))).toBe(true);
      const epicDir = path.join(goalDir, "iterations/1/epics", layer);
      expect(fs.existsSync(path.join(epicDir, "summary.md"))).toBe(true);
    }
  } finally {
    run.cleanup();
    repo.cleanup();
  }
}

function depthTwoTest(): void {
  it(
    "runs the fixture intent to depth 2 on the fake harness",
    runsFixtureAtDepthTwo,
    120_000,
  );
}

/** The runbook ships beside the fixture and names every fixture file. */
function runbookTest(): void {
  it("ships a runbook that names the fixture and the depth-2 evidence", () => {
    const skillDir = path.resolve(FIXTURE.dir, "../../skills/run-self-improve");
    const text = fs.readFileSync(
      path.join(skillDir, "saga-live-proof.md"),
      "utf8",
    );
    for (const file of ["intent.md", "process.yaml", "repo.yaml"]) {
      expect(text).toContain(`$PLUGIN/fixtures/saga/${file}`);
    }
    expect(text).toContain("hierarchy.depth: 2");
    expect(text).toContain('--run-config "$RUN"');
    expect(text).toContain("--step subarchitect");
    const flat = text.replace(/\\\s*\n\s*/g, " ").replace(/\s+/g, " ");
    expect(flat).toContain(
      'records --repo "$REPO" --goal bookmarks --run-config "$RUN" --step subarchitect',
    );
    expect(flat).toContain(
      'status --repo "$REPO" --goal bookmarks --run-config "$RUN"',
    );
    const skill = fs.readFileSync(path.join(skillDir, "SKILL.md"), "utf8");
    expect(skill).toContain("[saga-live-proof.md](saga-live-proof.md)");
  });
}

describe("saga live-proof fixture", () => {
  it("prepares the shipped fixture and validates both layers at depth 2", async () => {
    await preparesAndValidatesFixture();
  });
  depthTwoTest();
  runbookTest();
});
