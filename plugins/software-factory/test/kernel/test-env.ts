import path from "node:path";
import { Repo } from "../../src/core/git/repo.js";
import {
  type FakeHarness,
  type FakeTurnHandler,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { loadPrompts } from "../../src/kernel/prompts.js";
import { createFolderStore } from "../../src/kernel/store.js";
import type {
  GoalPaths,
  KernelRuntime,
  Outcome,
  RepoConfig,
  RunConfig,
} from "../../src/kernel/types.js";
import { processConfig } from "./helpers.js";

/** A done outcome with the empty concerns and forward lists; `patch` overrides. */
export function outcome(patch: Record<string, unknown> = {}): Outcome {
  const decision = patch.ending !== undefined ? {} : { status: "done" };
  return {
    ...decision,
    summary: "ok",
    concerns: [],
    forward: [],
    ...patch,
  } as Outcome;
}

/** A task step's outcome that ends ready to merge; `patch` overrides. */
export function integrated(patch: Record<string, unknown> = {}): Outcome {
  return outcome({ ending: { ending: "integrate" }, ...patch });
}

/** The patch of a task step that stops blocked: nothing to commit, the task parks. */
export function blocked(note: string) {
  return {
    ending: { ending: "no-commit", why: "blocked", note },
    summary: note,
  } as const;
}

/** A scripted turn that writes `patch` as an integrate outcome. */
export function delivers(patch: Record<string, unknown>): FakeTurnHandler {
  return (req, ctx) => {
    ctx.writeOutcome(integrated(patch));
    return fakeTurnResult(req);
  };
}

/**
 * A direct goal runtime over `root` with the given fake harness and run
 * aliases: folder store, no gates, prices from a test-local cache only.
 */
export function makeTestEnv(
  root: string,
  opts: { fake: FakeHarness; aliases: RunConfig["aliases"] },
): KernelRuntime {
  const process = processConfig();
  const repo: RepoConfig = {
    baseBranch: "main",
    artifactRoot: ".factory/artifacts",
    setup: [],
    gates: [],
  };
  const run: RunConfig = {
    aliases: opts.aliases,
    limits: { iterations: 1, planCheckRounds: 2 },
    sessions: {
      dir: "",
      keepRuns: 1,
      retention: "short",
      acpxRetentionHours: 48,
    },
    records: { dir: "" },
  };
  const paths: GoalPaths = {
    repoRoot: root,
    goalDir: path.join(root, "goal"),
    goalCheckout: root,
    integrationBranch: "factory/g",
    worktreeRoot: root,
    sessionsDir: path.join(root, "sessions"),
    recordsRoot: path.join(root, "goal", "records"),
    recordsDir: path.join(root, "goal", "records"),
    artifacts: { backend: "folder", root },
  };
  const repoInstance = new Repo({ mainRoot: root, worktreeRoot: root });
  return {
    paths,
    configs: { repo, process, run },
    repo: repoInstance,
    repos: [repoInstance],
    repoPaths: [paths],
    store: createFolderStore(path.join(root, "goal"), undefined, {}),
    harnesses: new Map([["fake", opts.fake]]),
    prompts: loadPrompts(process, root, {}),
    limits: { flows: {}, iterations: 1, planCheckRounds: 2 },
    exhaustedPools: new Map(),
    // Hermetic prices: the test-local cache, never the network.
    priceSource: {
      cachePath: path.join(root, "price-cache.json"),
      fetchModels: async () => {
        throw new Error("price fetch disabled in tests");
      },
    },
  };
}
