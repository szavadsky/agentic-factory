import { expect } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import yaml from "yaml";
import { dispatch } from "../../src/cli/dispatch.js";
import {
  FakeHarness,
  type FakeTurnHandler,
  fakeTurnIdentity,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { loadConfigs, resolveGoalPaths } from "../../src/kernel/config.js";
import { derive } from "../../src/kernel/derive.js";
import { parseIntentSlugs } from "../../src/kernel/intent-slugs.js";
import type { PriceSource } from "../../src/kernel/openrouter.js";
import { createFolderStore } from "../../src/kernel/store.js";
import type { ArtifactStore, State } from "../../src/kernel/types.js";
import { taskWorktreePath } from "../../src/kernel/worktree/names.js";
import { testPriceSource } from "../helpers/price-source.js";
import { createTmpRepo, type TmpRepo } from "../helpers/tmp-repo.js";
import { scriptKernelRoleFallbacks } from "./fake-defaults.js";
import { whenTurn } from "./s2-helpers.js";
import { outcome } from "./test-env.js";

export interface E2EGoal {
  repo: TmpRepo;
  goalDir: string;
  recordsDir: string;
  planPath: string;
  tasksDir: string;
}
export interface GoalOptions {
  runYaml?: string;
  repoYaml?: string;
  /** Process-layer override; the package defaults fill every other key. */
  processYaml?: string;
  /** `null` leaves the goal without a class so the front turn runs; default is a bigger-class goal. */
  classYaml?: string | null;
  onInfra?: "stop" | "wait-and-retry";
}

/** No steer debounce unless a test sets one: 0.1 ms rounds to 0. */
export const DEFAULT_RUN_YAML = [
  "aliases:",
  "  architect: { harness: fake, model: fake-architect }",
  "  pm: { harness: fake, model: fake-pm }",
  "  implementer: { harness: fake, model: fake-impl }",
  "  implementer-b: { harness: fake, model: fake-impl-b }",
  "  researcher: { harness: fake, model: fake-research }",
  "  reviewer: { harness: fake, model: fake-review }",
  "  qa: { harness: fake, model: fake-qa }",
  "  steward: { harness: fake, model: fake-steward }",
  "  plan-checker: { harness: fake, model: fake-check }",
  "  intent: { harness: fake, model: fake-intent }",
  "  plan-reviewer: { harness: fake, model: fake-plan-review }",
  "  pack-preparer: { harness: fake, model: fake-pack-prep }",
  "  digest: { harness: fake, model: fake-digest }",
  "semaphores:",
  "  - { name: overall, max: 1 }",
  "limits: { overallSemaphore: overall, iterations: 1, steerDebounceSeconds: 0.0001 }",
  "",
].join("\n");

const DEFAULT_REPO_YAML = [
  "baseBranch: main",
  "artifactRoot: .factory/artifacts",
  "setup: []",
  "gates: []",
  // These launches test other kernel phases and run no gate on purpose.
  "requireGates: false",
  "",
].join("\n");

export function makeGoal(opts: GoalOptions = {}): E2EGoal {
  const repo = createTmpRepo();
  repo.writeFile(".factory/repo.yaml", opts.repoYaml ?? DEFAULT_REPO_YAML);
  const runYaml = `${opts.runYaml ?? DEFAULT_RUN_YAML}${opts.onInfra ? `\nonInfra: ${opts.onInfra}` : ""}`;
  repo.writeFile(".factory/run.yaml", runYaml);
  if (opts.processYaml !== undefined)
    repo.writeFile(".factory/process.yaml", opts.processYaml);
  repo.commit("factory config");
  const goalDir = path.join(repo.dir, ".factory/artifacts/demo");
  fs.mkdirSync(goalDir, { recursive: true });
  fs.writeFileSync(
    path.join(goalDir, "intent.md"),
    "# Goal\n\nBuild the demo.\n",
    "utf8",
  );
  if (opts.classYaml !== null) {
    fs.writeFileSync(
      path.join(goalDir, "class.yaml"),
      opts.classYaml ?? "class: bigger\n",
      "utf8",
    );
  }
  const recordsDir = resolveGoalPaths(
    loadConfigs(repo.dir),
    repo.dir,
    "demo",
  ).recordsDir;
  return {
    repo,
    goalDir,
    recordsDir,
    planPath: path.join(goalDir, "plan.md"),
    tasksDir: path.join(goalDir, "tasks"),
  };
}

export async function launch(
  repo: TmpRepo,
  harness: FakeHarness,
  iterations = 1,
): Promise<number> {
  scriptKernelRoleFallbacks(harness);
  return dispatch(launchArgs(repo, iterations), {
    harnesses: { fake: harness },
    priceSource: testPriceSource(repo.dir),
  });
}

function launchArgs(repo: TmpRepo, iterations: number): string[] {
  return [
    "run",
    "--repo",
    repo.dir,
    "--goal",
    "demo",
    "--iterations",
    String(iterations),
  ];
}

/** CLI tests use the repo price cache, not the network; explicit deps win. */
function hermeticPriceSource(argv: string[]): PriceSource {
  let repo = process.cwd();
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--repo" && argv[i + 1]) {
      repo = argv[i + 1]!;
      i += 1;
    } else if (arg?.startsWith("--repo=")) {
      repo = arg.slice("--repo=".length);
    }
  }
  return testPriceSource(repo);
}
export async function expectDispatch(
  expected: number,
  argv: string[],
  deps: Parameters<typeof dispatch>[1],
): Promise<void> {
  for (const harness of Object.values(deps?.harnesses ?? {})) {
    if (harness instanceof FakeHarness) scriptKernelRoleFallbacks(harness);
  }
  const lines: string[] = [];
  const realLog = console.log;
  const realError = console.error;
  console.log = (...args: unknown[]) => {
    lines.push(args.map(String).join(" "));
    realLog(...args);
  };
  console.error = (...args: unknown[]) => {
    lines.push(args.map(String).join(" "));
    realError(...args);
  };
  let code: number;
  try {
    code = await dispatch(argv, {
      priceSource: hermeticPriceSource(argv),
      ...deps,
    });
  } finally {
    console.log = realLog;
    console.error = realError;
  }
  if (code !== expected) {
    throw new Error(
      `launch exit code ${code}, expected ${expected}; launch output:\n${lines.join("\n") || "(none)"}`,
    );
  }
}

export async function expectLaunch(
  expected: number,
  repo: TmpRepo,
  harness: FakeHarness,
  iterations = 1,
): Promise<void> {
  await expectDispatch(expected, launchArgs(repo, iterations), {
    harnesses: { fake: harness },
  });
}

/** The repo layer's explicit no-gate opt-out, for fixtures that run none. */
export function optOutOfGates(repo: TmpRepo): void {
  const file = path.join(repo.dir, ".factory/repo.yaml");
  const config = yaml.parse(fs.readFileSync(file, "utf8"));
  fs.writeFileSync(file, yaml.stringify({ ...config, requireGates: false }));
}

/**
 * The epic that owns a record, read from its `started.yaml`; undefined for
 * goal-level work. The record exists before its turn, so the request's outcome
 * path locates it.
 */
export function recordArchitect(
  req: Parameters<FakeTurnHandler>[0],
): string | undefined {
  if (!req.outcomePath) return undefined;
  let dir = path.dirname(req.outcomePath);
  while (true) {
    const startedPath = path.join(dir, "started.yaml");
    if (fs.existsSync(startedPath)) {
      const parsed = yaml.parse(fs.readFileSync(startedPath, "utf8"));
      return typeof parsed?.architect === "string"
        ? parsed.architect
        : undefined;
    }
    const parent = path.dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

/**
 * The PM scope a turn runs in: the epic's name for an epic PM, `goal` for the
 * top PM, undefined for any other turn.
 */
export function pmScopeOf(
  req: Parameters<FakeTurnHandler>[0],
): string | undefined {
  if (fakeTurnIdentity(req).step !== "pm") return undefined;
  return recordArchitect(req) ?? "goal";
}

/** A goal store reading the records root the goal fixture resolved. */
export function storeOf(goal: E2EGoal): ArtifactStore {
  return createFolderStore(
    goal.goalDir,
    undefined,
    {},
    undefined,
    goal.recordsDir,
  );
}

/** The records root a goal directory resolves to under its repository config. */
export function recordsDirForGoal(goalDir: string): string | undefined {
  let dir = path.resolve(goalDir);
  while (true) {
    if (
      fs.existsSync(path.join(dir, ".factory", "repo.yaml")) ||
      fs.existsSync(path.join(dir, ".git"))
    ) {
      try {
        return resolveGoalPaths(
          loadConfigs(dir),
          dir,
          path.basename(path.resolve(goalDir)),
        ).recordsDir;
      } catch {
        return undefined;
      }
    }
    const parent = path.dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

export function cleanup(goal: E2EGoal): void {
  goal.repo.cleanup();
}

export async function stateOf(
  goalDir: string,
  recordsDir?: string,
): Promise<State> {
  const store = createFolderStore(
    goalDir,
    undefined,
    {},
    undefined,
    recordsDir ?? recordsDirForGoal(goalDir),
  );
  return derive(await store.listTasks(), await store.listRecords());
}

/**
 * The architect's plan write. The architect also owns `delivery-status.md`, so
 * the fixture carries a satisfied row per deliverable slug the goal intent names.
 */
export function writePlan(goalDir: string, text: string): void {
  fs.writeFileSync(path.join(goalDir, "plan.md"), text, "utf8");
  const intent = path.join(goalDir, "intent.md");
  if (!fs.existsSync(intent)) return;
  const rows = parseIntentSlugs(fs.readFileSync(intent, "utf8"))
    .filter((item) => !item.ctxOnly)
    .map((item) => `- ${item.slug} — satisfied: fixture\n`);
  if (rows.length === 0) return;
  fs.writeFileSync(path.join(goalDir, "delivery-status.md"), rows.join(""));
}

export function writeTask(goalDir: string, text: string): void {
  const slug = /^slug:\s*(\S+)/m.exec(text)?.[1];
  if (!slug) throw new Error("task text has no slug");
  fs.mkdirSync(path.join(goalDir, "tasks"), { recursive: true });
  fs.writeFileSync(path.join(goalDir, "tasks", `${slug}.md`), text, "utf8");
}

/** The absolute task worktree the goal's kernel gives `slug`. */
export function taskWorktreeOf(goal: E2EGoal, slug: string): string {
  const paths = resolveGoalPaths(
    loadConfigs(goal.repo.dir),
    goal.repo.dir,
    "demo",
  );
  return taskWorktreePath({ paths }, slug);
}

/** The boundary's steer turn: route each pending steer to the architect. */
export function scriptSteerRoutes(
  harness: FakeHarness,
  steers: readonly string[],
): void {
  harness.script((req, ctx) => {
    ctx.writeOutcome(
      outcome({
        summary: "steers go to the architect",
        steerRoutes: steers.map((steer) => ({ steer, route: "architect" })),
      }),
    );
    return fakeTurnResult(req);
  });
}

/** Scripts the optional digest scout: it annotates the table the script already wrote. */
export function scriptDigest(
  harness: FakeHarness,
  goalDir: string,
  iteration: number,
): void {
  harness.script(
    (req, ctx) => {
      const digest = path.join(goalDir, `iterations/${iteration}/digest.md`);
      expect(fs.existsSync(digest)).toBe(true);
      fs.appendFileSync(digest, "\n## Loops\n- none\n", "utf8");
      ctx.writeOutcome(outcome({ summary: "digest scout done" }));
      return fakeTurnResult(req);
    },
    { when: (req) => fakeTurnIdentity(req).step === "digest" },
  );
}

/** Standard task text with one observable file. */
export function simpleTask(
  slug: string,
  file: string,
  opts: {
    deps?: string[];
    title?: string;
    body?: string;
    flow?: string;
    kind?: string;
  } = {},
): string {
  return [
    "---",
    `slug: ${slug}`,
    `title: ${opts.title ?? `Create ${file}`}`,
    `kind: ${opts.kind ?? "task"}`,
    `flow: ${opts.flow ?? "implement-review"}`,
    `deps: [${(opts.deps ?? []).join(", ")}]`,
    "source: plan",
    "---",
    "",
    opts.body ?? `Create ${file}.`,
    "",
    `Done when: ${file} exists.`,
    "",
  ].join("\n");
}

export function implementerTurn(
  file: string,
  extra?: (cwd: string) => void,
): FakeTurnHandler {
  return (req, ctx) => {
    fs.writeFileSync(path.join(req.cwd!, file), `${file}\n`, "utf8");
    extra?.(req.cwd!);
    const summary = `${file} created`;
    ctx.writeOutcome(
      outcome({
        summary,
        changeSummary: summary,
        ending: { ending: "integrate" },
      }),
    );
    return fakeTurnResult(req);
  };
}

/** Every step record the goal's store holds. */
export async function recordsOf(goal: E2EGoal) {
  return createFolderStore(
    goal.goalDir,
    undefined,
    {},
    undefined,
    goal.recordsDir,
  ).listRecords();
}

/** A harness whose every turn finishes the goal. */
export function doneHarness(): FakeHarness {
  const harness = new FakeHarness({ id: "fake" });
  harness.script((req, ctx) => {
    ctx.writeOutcome(outcome({ summary: "goal met", decision: "done" }));
    return fakeTurnResult(req);
  });
  scriptKernelRoleFallbacks(harness);
  return harness;
}

/** Implement, get `changes`, fix, get `approve`: the resume path of a fix round. */
export function scriptFix(harness: FakeHarness): void {
  harness.script((req, ctx) => {
    fs.writeFileSync(path.join(req.cwd!, "task.txt"), "v1\n", "utf8");
    ctx.writeOutcome(
      outcome({
        ending: { ending: "integrate" },
        summary: "v1",
        changeSummary: "v1",
      }),
    );
    return fakeTurnResult(req);
  });
  harness.script((req, ctx) => {
    ctx.writeOutcome(
      outcome({
        ending: { ending: "integrate" },
        summary: "needs a fix",
        verdict: "changes",
        changeSummary: "v1 needs fix",
      }),
    );
    return fakeTurnResult(req);
  });
  harness.script((req, ctx) => {
    fs.writeFileSync(path.join(req.cwd!, "task.txt"), "v2\n", "utf8");
    ctx.writeOutcome(
      outcome({
        ending: { ending: "integrate" },
        summary: "v2",
        changeSummary: "v2",
      }),
    );
    return fakeTurnResult(req);
  });
  harness.script((req, ctx) => {
    ctx.writeOutcome(
      outcome({
        ending: { ending: "integrate" },
        summary: "approved",
        verdict: "approve",
        changeSummary: "v2 approved",
      }),
    );
    return fakeTurnResult(req);
  });
}

export interface WorkTurn {
  slug: string;
  step: string;
}

/** Every task turn in start order: implement writes its file, the verdicts accept. */
export function scriptOrderedWork(
  harness: FakeHarness,
  turns: WorkTurn[],
): void {
  const handler: FakeTurnHandler = (req, ctx) => {
    const { slug, step } = fakeTurnIdentity(req);
    turns.push({ slug: slug!, step: step! });
    if (step === "implement") {
      fs.writeFileSync(path.join(req.cwd!, `${slug}.txt`), `${slug}\n`, "utf8");
      ctx.writeOutcome(
        outcome({
          ending: { ending: "integrate" },
          summary: `${slug} implemented`,
          changeSummary: `${slug} implemented`,
        }),
      );
    } else if (step === "qa") {
      ctx.writeOutcome(
        outcome({
          ending: { ending: "integrate" },
          summary: `${slug} qa accepted`,
          qa: { verdict: "accept" },
        }),
      );
    } else {
      ctx.writeOutcome(
        outcome({
          ending: { ending: "integrate" },
          summary: `${slug} approved`,
          verdict: "approve",
          changeSummary: `${slug} approved`,
        }),
      );
    }
    return fakeTurnResult(req);
  };
  for (const step of ["implement", "qa", "review"]) {
    harness.script(handler, { when: whenTurn({ step }), fallback: true });
  }
}
