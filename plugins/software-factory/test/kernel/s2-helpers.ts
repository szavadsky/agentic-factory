import fs from "node:fs";
import path from "node:path";
import yaml from "yaml";
import { Repo } from "../../src/core/git/repo.js";
import type { SemaphoreDeclaration } from "../../src/core/semaphores-types.js";
import {
  type FakeHarness,
  type FakeTurnHandler,
  fakeTurnIdentity,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import type { TurnRequest } from "../../src/harness/types.js";
import {
  loadConfigs,
  resolveGoalPaths,
  toLimits,
} from "../../src/kernel/config.js";
import { derive } from "../../src/kernel/derive.js";
import { executeTaskAction } from "../../src/kernel/flow.js";
import { loadInfraHandling } from "../../src/kernel/infra-handling.js";
import { writePriceCache } from "../../src/kernel/openrouter.js";
import { PACK_PREP_STEP } from "../../src/kernel/pack-prep.js";
import { STOPPED_TASK_SETTLER_STEP } from "../../src/kernel/pending-signal.js";
import type { PriceTable } from "../../src/kernel/pricing.js";
import { loadPrompts } from "../../src/kernel/prompts.js";
import { spikeReportPath } from "../../src/kernel/spike-report.js";
import { createArtifactStore } from "../../src/kernel/store-backend.js";
import type {
  KernelRuntime,
  Outcome,
  TaskFile,
} from "../../src/kernel/types.js";
import { prepareIntegrationCheckout } from "../../src/kernel/worktree.js";
import { createTmpRepo, type TmpRepo } from "../helpers/tmp-repo.js";
import { scriptKernelRoleFallbacks } from "./fake-defaults.js";
import { outcome } from "./test-env.js";
export interface FlowRepoOptions {
  classYaml?: string | null;
  gates?: {
    id: string;
    command: string;
    semaphores?: string[];
    env?: Record<string, string>;
    format?: {
      junit?: string;
      ctrf?: string;
      sarif?: string;
      regex?: { pattern: string; tool?: string; rule?: string }[];
    };
    timeoutSec?: number;
    windowsTimeoutSec?: number;
    tier?: "fast" | "slow";
    describe?: string;
  }[];
  setup?: string[];
  /** `artifacts` in `.factory/repo.yaml`; absent keeps the schema default. */
  artifacts?: {
    backend: "folder" | "same-repo" | "git-repo";
    root?: string;
    remote?: string;
  };
  gateBaseline?: boolean;
  /** Per-cause park defaults the PM's stall brief reads. */
  parkRoutes?: Record<
    string,
    { action: string; reason: string; exception: string }
  >;
  /** Raw `.factory/process.yaml` override. */
  process?: Record<string, unknown>;
  limits?: Record<string, unknown>;
  onInfra?: "stop" | "wait-and-retry";
  semaphores?: SemaphoreDeclaration[];
  repoSemaphores?: SemaphoreDeclaration[];
  harnessSemaphores?: Record<string, string>;
  /** Alias name -> quota pool the alias draws on; applied to the default aliases. */
  subscriptions?: Record<string, string>;
  /** Seed for the repo-local price cache, for harnesses that report no cost. */
  priceTable?: PriceTable;
  aliases?: Record<
    string,
    {
      harness: string;
      model: string;
      effort?: string;
      subscription?: string;
      escalateTo?: string;
      fallbacks?: (
        | { alias: string }
        | {
            harness?: string;
            model: string;
            effort?: string;
            subscription?: string;
            sharesPool?: true;
          }
      )[];
      timeouts?: {
        responseMs?: number;
        noProgressMs?: number;
        abortMs?: number;
      };
    }
  >;
  goal?: string;
  /** `.factory/repo.yaml` identity for commits the engine authors. */
  identity?: { name: string; email: string };
  /** Seed Git and commit the config; false skips host-latency Git spawns for folder-only fixtures, and commitConfig=false keeps the template's initial commit only (requires git). */
  git?: boolean;
  commitConfig?: boolean;
}

export interface FlowRepo {
  repo: TmpRepo;
  goalDir: string;
  recordsDir: string;
  goal: string;
}
/** Repo-local price cache; `setupFlowRepo` seeds it when given a table. */
function priceCachePath(repoDir: string): string {
  return path.join(repoDir, ".factory", "price-cache.json");
}

/** The pack preparer's only decision: the sections this iteration pastes whole. */
export function scriptPackPreparer(
  harness: FakeHarness,
  fullSections: readonly string[],
): void {
  harness.script(
    (req, ctx) => {
      ctx.writeOutcome(outcome({ packFullSections: fullSections }));
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: PACK_PREP_STEP }) },
  );
}

/**
 * Binds a fake turn to its request by record-path identity; omitted fields match anything.
 * Concurrent tests bind this way so call order cannot hand a turn the wrong handler.
 */
export function whenTurn(want: {
  slug?: string;
  step?: string;
}): (req: TurnRequest) => boolean {
  return (req) => {
    const identity = fakeTurnIdentity(req, STOPPED_TASK_SETTLER_STEP);
    if (want.slug !== undefined && identity.slug !== want.slug) return false;
    if (want.step !== undefined && identity.step !== want.step) return false;
    return true;
  };
}

/** The full boundary and flow vocabulary every direct-runtime fixture wires. */
export const DEFAULT_ALIASES: NonNullable<FlowRepoOptions["aliases"]> = {
  architect: { harness: "fake", model: "fake-architect" },
  pm: { harness: "fake", model: "fake-pm" },
  digest: { harness: "fake", model: "fake-digest" },
  implementer: { harness: "fake", model: "fake-impl" },
  "implementer-b": { harness: "fake", model: "fake-impl-b" },
  researcher: { harness: "fake", model: "fake-research" },
  reviewer: { harness: "fake", model: "fake-review" },
  qa: { harness: "fake", model: "fake-qa" },
  steward: { harness: "fake", model: "fake-steward" },
  "plan-checker": { harness: "fake", model: "fake-check" },
  intent: { harness: "fake", model: "fake-intent" },
  "plan-reviewer": { harness: "fake", model: "fake-plan-review" },
  "pack-preparer": { harness: "fake", model: "fake-pack-prep" },
};

/** The records root a goal resolves to under the test repository config. */
function recordsDirOf(repo: TmpRepo, goal: string): string {
  return resolveGoalPaths(loadConfigs(repo.dir), repo.dir, goal).recordsDir;
}

export function setupFlowRepo(opts: FlowRepoOptions = {}): FlowRepo {
  const goal = opts.goal ?? "demo";
  const repo = createTmpRepo({ template: opts.git !== false });
  const gates = opts.gates ?? [{ id: "readme", command: "test -f README.md" }];
  repo.writeFile(
    ".factory/repo.yaml",
    yaml.stringify({
      baseBranch: "main",
      artifactRoot: ".factory/artifacts",
      ...(opts.artifacts ? { artifacts: opts.artifacts } : {}),
      ...(opts.gateBaseline ? { gateBaseline: true } : {}),
      setup: opts.setup ?? [],
      gates: gates.map((g) => ({
        id: g.id,
        command: g.command,
        ...(g.semaphores ? { semaphores: g.semaphores } : {}),
        ...(g.env ? { env: g.env } : {}),
        ...(g.format ? { format: g.format } : {}),
        ...(g.timeoutSec !== undefined ? { timeoutSec: g.timeoutSec } : {}),
        ...(g.windowsTimeoutSec !== undefined
          ? { windowsTimeoutSec: g.windowsTimeoutSec }
          : {}),
        ...(g.tier ? { tier: g.tier } : {}),
        ...(g.describe ? { describe: g.describe } : {}),
      })),
      ...(opts.repoSemaphores ? { semaphores: opts.repoSemaphores } : {}),
      ...(opts.identity ? { identity: opts.identity } : {}),
      ...(opts.parkRoutes ? { parkRoutes: opts.parkRoutes } : {}),
    }),
  );
  // The package default flow includes QA; a test that narrows its aliases
  // keeps the neutral QA binding rather than failing pre-flight for it.
  const aliases = opts.aliases
    ? {
        qa: opts.aliases.qa ?? opts.aliases.reviewer ?? DEFAULT_ALIASES.qa!,
        ...opts.aliases,
      }
    : DEFAULT_ALIASES;
  const bindings = Object.fromEntries(
    Object.entries(aliases).map(([name, alias]) => {
      const subscription = opts.subscriptions?.[name];
      return [
        name,
        subscription === undefined ? alias : { ...alias, subscription },
      ];
    }),
  );
  const defaultOverall =
    opts.semaphores === undefined &&
    opts.limits?.overallSemaphore === undefined;
  const semaphores =
    opts.semaphores ??
    (defaultOverall ? [{ name: "overall", max: 1 }] : undefined);
  repo.writeFile(
    ".factory/run.yaml",
    yaml.stringify({
      ...(opts.onInfra !== undefined ? { onInfra: opts.onInfra } : {}),
      ...(semaphores ? { semaphores } : {}),
      ...(opts.harnessSemaphores
        ? {
            harnesses: Object.fromEntries(
              Object.entries(opts.harnessSemaphores).map(([id, semaphore]) => [
                id,
                {
                  semaphore,
                  options: {},
                  compaction: {
                    enabled: false,
                    reason: "the test harness runs no compaction command",
                  },
                },
              ]),
            ),
          }
        : {}),
      aliases: bindings,
      limits: {
        iterations: 1,
        ...(defaultOverall ? { overallSemaphore: "overall" } : {}),
        // Tests that exercise the debounce set their own window; 0.1 ms rounds to 0.
        steerDebounceSeconds: 0.0001,
        ...(opts.limits ?? {}),
      },
    }),
  );
  if (opts.priceTable) {
    writePriceCache(priceCachePath(repo.dir), opts.priceTable);
  }
  if (opts.process) {
    repo.writeFile(".factory/process.yaml", yaml.stringify(opts.process));
  }
  if (opts.git !== false && opts.commitConfig !== false)
    repo.commit("factory config");
  const goalDir = path.join(repo.dir, ".factory/artifacts", goal);
  fs.mkdirSync(goalDir, { recursive: true });
  fs.writeFileSync(
    path.join(goalDir, "intent.md"),
    "# Goal\n\nTest goal.\n",
    "utf8",
  );
  if (typeof opts.classYaml === "string") {
    fs.writeFileSync(path.join(goalDir, "class.yaml"), opts.classYaml, "utf8");
  }
  return { repo, goalDir, recordsDir: recordsDirOf(repo, goal), goal };
}

/** Builds the runtime over a flow repo; tests touching no checkout pass `{ prepareIntegrationCheckout: false }` to skip its Git spawns. */
export async function makeRuntime(
  repo: TmpRepo,
  goal: string,
  harnesses: Record<string, FakeHarness>,
  opts: { prepareIntegrationCheckout?: boolean } = {},
): Promise<KernelRuntime> {
  for (const harness of Object.values(harnesses))
    scriptKernelRoleFallbacks(harness);
  const configs = loadConfigs(repo.dir);
  // A test repo written before QA may name only its reviewer; the package
  // default flow still needs the alias, so mirror the reviewer's binding.
  if (!configs.run.aliases.qa && configs.run.aliases.reviewer) {
    configs.run.aliases.qa = configs.run.aliases.reviewer;
  }
  const paths = resolveGoalPaths(configs, repo.dir, goal);
  const store = createArtifactStore(paths, configs.process.taskTypes);
  await store.ensureLayout();
  const repoInstance = new Repo({
    mainRoot: repo.dir,
    worktreeRoot: paths.worktreeRoot,
    identity: configs.repo.identity,
  });
  const runtime: KernelRuntime = {
    paths,
    configs,
    repo: repoInstance,
    repos: [repoInstance],
    repoPaths: [paths],
    store,
    harnesses: new Map(Object.entries(harnesses)),
    prompts: loadPrompts(configs.process, repo.dir, {
      aliases: configs.run.aliases,
      run: configs.run,
      repo: configs.repo,
      goalDir: paths.goalDir,
      runConfigPath: configs.files?.run,
    }),
    limits: toLimits(configs),
    exhaustedPools: new Map(),
    failedTiers: new Map(),
    infraHandling: await loadInfraHandling(paths.recordsDir),
    // Hermetic prices: the repo-local cache, never the network.
    priceSource: {
      cachePath: priceCachePath(repo.dir),
      fetchModels: async () => {
        throw new Error("price fetch disabled in tests");
      },
    },
  };
  if (opts.prepareIntegrationCheckout !== false) {
    await prepareIntegrationCheckout(runtime);
  }
  return runtime;
}

export async function writeTask(
  runtime: KernelRuntime,
  task: TaskFile,
): Promise<void> {
  await runtime.store.writeTask(task);
}

/**
 * Runs a task's productive flow steps the way dispatch would, without the wave
 * end: tests that need the head to move after the task's checks drive these
 * first, then land a concurrent change.
 */
export async function runTaskSteps(
  runtime: KernelRuntime,
  file: TaskFile,
  steps: readonly string[] = ["implement", "qa", "review"],
): Promise<void> {
  for (const step of steps) {
    const state = derive(
      await runtime.store.listTasks(),
      await runtime.store.listRecords(),
      runtime.configs.process.flows,
    ).tasks[file.slug];
    if (!state) throw new Error(`no derived state for ${file.slug}`);
    await executeTaskAction(
      runtime,
      file,
      { kind: "step", slug: file.slug, step, round: state.round },
      1,
      state,
    );
  }
}

export function goalCheckout(repo: TmpRepo, goal: string): string {
  return resolveGoalPaths(loadConfigs(repo.dir), repo.dir, goal).goalCheckout;
}

export function addGoal(repo: TmpRepo, goal: string): void {
  const goalDir = path.join(repo.dir, ".factory", "artifacts", goal);
  fs.mkdirSync(goalDir, { recursive: true });
  fs.writeFileSync(
    path.join(goalDir, "intent.md"),
    `# Goal\n\n${goal}\n`,
    "utf8",
  );
}

export function cleanupFlowRepo(repo: TmpRepo): void {
  repo.cleanup();
}

/**
 * A two-party rendezvous for concurrency assertions. Each of the two
 * concurrent turns awaits the returned gate after recording itself active;
 * the first arrival blocks until the peer arrives (or the timeout fires), so
 * the overlap the max-concurrency assertion measures no longer depends on
 * scheduling luck under load. Late arrivals pass straight through.
 */
export function twoPartyBarrier(timeoutMs = 10_000): () => Promise<void> {
  const shared = { arrived: 0 };
  return async () => {
    shared.arrived += 1;
    const start = Date.now();
    while (shared.arrived < 2) {
      if (Date.now() - start > timeoutMs) {
        throw new Error(
          `two-party barrier timed out with ${shared.arrived}/2 turns arrived`,
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  };
}

function workOutcome(slug: string, isReview: boolean): Outcome {
  return isReview
    ? outcome({
        ending: { ending: "integrate" },
        summary: `${slug} approved`,
        verdict: "approve",
        changeSummary: `${slug} reviewed`,
      })
    : outcome({
        ending: { ending: "integrate" },
        summary: `${slug} implemented`,
        changeSummary: `${slug} implemented`,
      });
}

/** A handler that writes one file per task and approves its review. */
export function filePerTaskHandler(
  counter: { active: number; max: number },
  delayMs = 20,
  barrier?: () => Promise<void>,
) {
  return async (
    req: Parameters<FakeHarness["turn"]>[0],
    ctx: { writeOutcome(value: unknown): void },
  ) => {
    counter.active += 1;
    counter.max = Math.max(counter.max, counter.active);
    try {
      if (barrier) await barrier();
      else await new Promise((resolve) => setTimeout(resolve, delayMs));
      const slug = path.basename(req.cwd!);
      const isReview = fakeTurnIdentity(req).step === "review";
      if (!isReview) {
        fs.writeFileSync(path.join(req.cwd!, `${slug}.txt`), `${slug}\n`);
      }
      ctx.writeOutcome(workOutcome(slug, isReview));
      return fakeTurnResult(req);
    } finally {
      counter.active -= 1;
    }
  };
}

/** Fallback work turns: implement writes `<slug>.txt` (and the spike report for `probe`), review approves. */
export function scriptWork(harness: FakeHarness): void {
  const handler: FakeTurnHandler = (req, ctx) => {
    const slug = path.basename(req.cwd!);
    const isReview = fakeTurnIdentity(req).step === "review";
    if (!isReview) {
      fs.writeFileSync(path.join(req.cwd!, `${slug}.txt`), `${slug}\n`, "utf8");
      if (slug === "probe") {
        const report = path.join(req.cwd!, spikeReportPath("probe"));
        fs.mkdirSync(path.dirname(report), { recursive: true });
        fs.writeFileSync(report, "# Finding\n\nIt works.\n", "utf8");
      }
    }
    ctx.writeOutcome(workOutcome(slug, isReview));
    return fakeTurnResult(req);
  };
  for (const step of ["implement", "review"]) {
    harness.script(handler, { when: whenTurn({ step }), fallback: true });
  }
}

/**
 * Scripts one stall-PM turn that leaves every listed slug parked. For
 * dispatches that stall on purpose: the turn answers, the reasons land in
 * the stall-routes record, and dispatch ends at the boundary as today.
 */
/** Binds the kernel settler turn's verdict; it persists for every settler call. */
export function scriptSettler(
  harness: FakeHarness,
  patch: { summary: string; verdict: "approve" | "changes" | "reject" },
): void {
  let handler: FakeTurnHandler;
  const register = () =>
    harness.script(handler, {
      when: whenTurn({ step: STOPPED_TASK_SETTLER_STEP }),
    });
  handler = (req, ctx) => {
    register();
    const { status: _s, ...base } = outcome(patch);
    ctx.writeOutcome({ ...base, ending: { ending: "integrate" } });
    return fakeTurnResult(req);
  };
  register();
}

export { scriptStallJudgedNothing, scriptStallLeave } from "./stall-helpers.js";
