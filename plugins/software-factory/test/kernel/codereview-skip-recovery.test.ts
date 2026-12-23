import { describe, expect, it } from "bun:test";
import path from "node:path";
import { runBoundary } from "../../src/kernel/boundary.js";
import { recoverOpenMerge } from "../../src/kernel/integrate/landing-recovery.js";
import { scriptMeta } from "../../src/kernel/record.js";
import type { RefMovePlan, TaskFile } from "../../src/kernel/types.js";
import { boundaryFixture, type Fixture } from "./boundary-gate-helpers.js";
import {
  addSiblingRepo,
  codereviewCalls,
  configureCodereviewFlow,
  headOf,
  scriptFlow,
  seedBaseline,
  skipRecords,
} from "./codereview-skip-helpers.js";
import { cleanupFlowRepo } from "./s2-helpers.js";

function mergeTaskFile(slug: string): TaskFile {
  return {
    slug,
    title: slug,
    type: "development",
    kind: "development",
    flow: "development",
    deps: [],
    relatedIntentSlugs: [],
    revision: 0,
    source: "plan.md",
    body: "",
  };
}

async function recordCrashedMerge(
  fx: Fixture,
  slug: string,
  commit: string,
  refMoves?: RefMovePlan[],
): Promise<void> {
  const turn = await fx.runtime.store.startRecord({
    ...scriptMeta(1, "merge", { slug, architect: "main" }),
    commit,
    ...(refMoves ? { refMoves } : {}),
  });
  await fx.runtime.store.records.close(path.basename(turn.dir), {
    stop: { kind: "infra", cause: "crash" },
    ok: false,
    orphan: {
      reason: "record left unended by a dead launch",
      closedBy: "recovery",
      checkedAt: new Date().toISOString(),
    },
  });
}

async function replayOpenMerge(fx: Fixture, slug: string): Promise<void> {
  const { runtime } = fx;
  const savedPaths = runtime.paths;
  const savedRepoPaths = runtime.repoPaths;
  // makeTestEnv nests goalDir inside repo.dir; keep syncCheckout's `git clean -fd` from wiping the store.
  runtime.paths = {
    ...savedPaths,
    goalCheckout: path.join(savedPaths.repoRoot, ".no-goal-checkout"),
  };
  runtime.repoPaths = savedRepoPaths.map((entry) => ({
    ...entry,
    goalCheckout: path.join(entry.repoRoot, ".no-goal-checkout"),
  }));
  try {
    const records = await runtime.store.listRecords();
    const recovered = await recoverOpenMerge(
      runtime,
      mergeTaskFile(slug),
      records,
      1,
      1,
    );
    expect(recovered).toBe(true);
    const settled = (await runtime.store.listRecords()).filter(
      (record) =>
        record.slug === slug && record.step === "merge" && record.ok === true,
    );
    expect(settled).toHaveLength(1);
    expect(settled[0]?.cause?.detail).toBe("recovered merge after crash");
  } finally {
    runtime.paths = savedPaths;
    runtime.repoPaths = savedRepoPaths;
  }
}

describe("codereview skip rule: recovery deduplication", () => {
  it("skips a second review when recovery only confirms an already reviewed crash landing", async () => {
    const fx = await boundaryFixture({ tasks: [] });
    try {
      configureCodereviewFlow(fx.runtime);
      scriptFlow(fx);
      const baseline = headOf(fx);
      fx.repo.writeFile("landed.txt", "landed\n");
      fx.repo.git(["add", "landed.txt"]);
      fx.repo.git(["commit", "-m", "factory: merge alpha"]);
      const landed = headOf(fx);
      const moves: RefMovePlan[] = [
        {
          repoRoot: fx.repo.dir,
          ref: "refs/heads/main",
          from: baseline,
          to: landed,
        },
      ];
      await seedBaseline(fx, baseline);
      await recordCrashedMerge(fx, "alpha", landed, moves);

      await runBoundary(fx.runtime, {
        relaunch: false,
        launchReason: "relaunch",
      });
      expect(codereviewCalls(fx.harness)).toBe(1);

      scriptFlow(fx);
      await replayOpenMerge(fx, "alpha");
      await runBoundary(fx.runtime, {
        relaunch: false,
        launchReason: "relaunch",
      });

      expect(codereviewCalls(fx.harness)).toBe(1);
      const skips = await skipRecords(fx);
      expect(skips).toHaveLength(1);
      expect(skips[0]?.cause?.detail).toContain(
        "the last successful codereview",
      );
    } finally {
      cleanupFlowRepo(fx.repo);
    }
  }, 120_000);

  it("runs the review when recovery confirms a crash landing whose sibling ref move published after the review", async () => {
    const fx = await boundaryFixture({ tasks: [] });
    const sibling = addSiblingRepo(fx);
    try {
      configureCodereviewFlow(fx.runtime);
      scriptFlow(fx);
      const baseline = headOf(fx);
      fx.repo.writeFile("landed.txt", "landed\n");
      fx.repo.git(["add", "landed.txt"]);
      fx.repo.git(["commit", "-m", "factory: merge alpha primary"]);
      const landedPrimary = headOf(fx);

      const siblingBefore = sibling.git(["rev-parse", "HEAD"]).stdout.trim();
      const siblingTree = sibling
        .git(["rev-parse", "HEAD^{tree}"])
        .stdout.trim();
      const landedSibling = sibling
        .git(["commit-tree", siblingTree, "-p", siblingBefore, "-m", "sibling"])
        .stdout.trim();

      const moves: RefMovePlan[] = [
        {
          repoRoot: fx.repo.dir,
          ref: "refs/heads/main",
          from: baseline,
          to: landedPrimary,
        },
        {
          repoRoot: sibling.dir,
          ref: "refs/heads/main",
          from: siblingBefore,
          to: landedSibling,
        },
      ];
      await seedBaseline(fx, baseline);
      await recordCrashedMerge(fx, "alpha", landedPrimary, moves);

      await runBoundary(fx.runtime, {
        relaunch: false,
        launchReason: "relaunch",
      });
      expect(codereviewCalls(fx.harness)).toBe(1);

      scriptFlow(fx);
      sibling.git(["update-ref", "refs/heads/main", landedSibling]);
      await replayOpenMerge(fx, "alpha");

      await runBoundary(fx.runtime, {
        relaunch: false,
        launchReason: "relaunch",
      });

      expect(codereviewCalls(fx.harness)).toBe(2);
      expect(await skipRecords(fx)).toHaveLength(0);
    } finally {
      cleanupFlowRepo(sibling);
      cleanupFlowRepo(fx.repo);
    }
  }, 120_000);

  it("runs the review when a crash landing was first published after a steer-triggered review", async () => {
    const fx = await boundaryFixture({ tasks: [] });
    try {
      configureCodereviewFlow(fx.runtime);
      scriptFlow(fx);
      const baseline = headOf(fx);
      const tree = fx.repo.git(["rev-parse", "HEAD^{tree}"]).stdout.trim();
      const planned = fx.repo
        .git(["commit-tree", tree, "-p", baseline, "-m", "planned squash"])
        .stdout.trim();
      const moves: RefMovePlan[] = [
        {
          repoRoot: fx.repo.dir,
          ref: "refs/heads/main",
          from: baseline,
          to: planned,
        },
      ];
      await seedBaseline(fx, baseline);
      await recordCrashedMerge(fx, "alpha", planned, moves);

      await runBoundary(fx.runtime, {
        relaunch: false,
        launchReason: "steer",
      });
      expect(codereviewCalls(fx.harness)).toBe(1);

      scriptFlow(fx);
      fx.repo.git(["update-ref", "refs/heads/main", planned]);
      await replayOpenMerge(fx, "alpha");

      await runBoundary(fx.runtime, {
        relaunch: false,
        launchReason: "relaunch",
      });

      expect(codereviewCalls(fx.harness)).toBe(2);
      expect(await skipRecords(fx)).toHaveLength(0);
    } finally {
      cleanupFlowRepo(fx.repo);
    }
  }, 120_000);
});

describe("codereview skip rule: recovery follow-ups and late publications", () => {
  it("runs the review when a new landing follows recovery of an already reviewed crash landing", async () => {
    const fx = await boundaryFixture({ tasks: [] });
    try {
      configureCodereviewFlow(fx.runtime);
      scriptFlow(fx);
      const baseline = headOf(fx);
      fx.repo.writeFile("landed.txt", "landed\n");
      fx.repo.git(["add", "landed.txt"]);
      fx.repo.git(["commit", "-m", "factory: merge alpha"]);
      const landed = headOf(fx);
      const moves: RefMovePlan[] = [
        {
          repoRoot: fx.repo.dir,
          ref: "refs/heads/main",
          from: baseline,
          to: landed,
        },
      ];
      await seedBaseline(fx, baseline);
      await recordCrashedMerge(fx, "alpha", landed, moves);

      await runBoundary(fx.runtime, {
        relaunch: false,
        launchReason: "relaunch",
      });
      expect(codereviewCalls(fx.harness)).toBe(1);

      scriptFlow(fx);
      await replayOpenMerge(fx, "alpha");
      fx.repo.writeFile("beta.txt", "beta\n");
      fx.repo.git(["add", "beta.txt"]);
      fx.repo.git(["commit", "-m", "factory: merge beta"]);
      const beta = headOf(fx);
      await fx.runtime.store.appendRecord(
        scriptMeta(1, "merge", { slug: "beta", architect: "main" }),
        {
          ok: true,
          commit: beta,
          refMoves: [
            {
              repoRoot: fx.repo.dir,
              ref: "refs/heads/main",
              from: landed,
              to: beta,
            },
          ],
        },
      );

      await runBoundary(fx.runtime, {
        relaunch: false,
        launchReason: "relaunch",
      });

      expect(codereviewCalls(fx.harness)).toBe(2);
      expect(await skipRecords(fx)).toHaveLength(0);
    } finally {
      cleanupFlowRepo(fx.repo);
    }
  }, 120_000);

  it("skips a second review when legacy commit-only recovery confirms an already reviewed crash landing", async () => {
    const fx = await boundaryFixture({ tasks: [] });
    try {
      configureCodereviewFlow(fx.runtime);
      scriptFlow(fx);
      const baseline = headOf(fx);
      fx.repo.writeFile("landed.txt", "landed\n");
      fx.repo.git(["add", "landed.txt"]);
      fx.repo.git(["commit", "-m", "factory: merge alpha"]);
      const landed = headOf(fx);
      await seedBaseline(fx, baseline);
      await recordCrashedMerge(fx, "alpha", landed);

      await runBoundary(fx.runtime, {
        relaunch: false,
        launchReason: "relaunch",
      });
      expect(codereviewCalls(fx.harness)).toBe(1);

      scriptFlow(fx);
      await replayOpenMerge(fx, "alpha");
      await runBoundary(fx.runtime, {
        relaunch: false,
        launchReason: "relaunch",
      });

      expect(codereviewCalls(fx.harness)).toBe(1);
      const skips = await skipRecords(fx);
      expect(skips).toHaveLength(1);
      expect(skips[0]?.cause?.detail).toContain(
        "the last successful codereview",
      );
    } finally {
      cleanupFlowRepo(fx.repo);
    }
  }, 120_000);

  it("runs the review when a journaled crash move publishes after a review without a recovery record", async () => {
    const fx = await boundaryFixture({ tasks: [] });
    try {
      configureCodereviewFlow(fx.runtime);
      scriptFlow(fx);
      const baseline = headOf(fx);
      const tree = fx.repo.git(["rev-parse", "HEAD^{tree}"]).stdout.trim();
      const planned = fx.repo
        .git(["commit-tree", tree, "-p", baseline, "-m", "planned squash"])
        .stdout.trim();
      const moves: RefMovePlan[] = [
        {
          repoRoot: fx.repo.dir,
          ref: "refs/heads/main",
          from: baseline,
          to: planned,
        },
      ];
      await seedBaseline(fx, baseline);
      await recordCrashedMerge(fx, "alpha", planned, moves);

      await runBoundary(fx.runtime, { relaunch: false, launchReason: "steer" });
      expect(codereviewCalls(fx.harness)).toBe(1);

      scriptFlow(fx);
      fx.repo.git(["update-ref", "refs/heads/main", planned]);
      await runBoundary(fx.runtime, {
        relaunch: false,
        launchReason: "relaunch",
      });
      expect(codereviewCalls(fx.harness)).toBe(2);
      expect(await skipRecords(fx)).toHaveLength(0);

      scriptFlow(fx);
      await runBoundary(fx.runtime, {
        relaunch: false,
        launchReason: "relaunch",
      });
      expect(codereviewCalls(fx.harness)).toBe(2);
      expect(await skipRecords(fx)).toHaveLength(1);
    } finally {
      cleanupFlowRepo(fx.repo);
    }
  }, 120_000);

  it("runs the review when a legacy commit-only crash merge publishes after a review without a recovery record", async () => {
    const fx = await boundaryFixture({ tasks: [] });
    try {
      configureCodereviewFlow(fx.runtime);
      scriptFlow(fx);
      const baseline = headOf(fx);
      const tree = fx.repo.git(["rev-parse", "HEAD^{tree}"]).stdout.trim();
      const planned = fx.repo
        .git(["commit-tree", tree, "-p", baseline, "-m", "planned squash"])
        .stdout.trim();
      await seedBaseline(fx, baseline);
      await recordCrashedMerge(fx, "alpha", planned);

      await runBoundary(fx.runtime, { relaunch: false, launchReason: "steer" });
      expect(codereviewCalls(fx.harness)).toBe(1);

      scriptFlow(fx);
      fx.repo.git(["update-ref", "refs/heads/main", planned]);
      await runBoundary(fx.runtime, {
        relaunch: false,
        launchReason: "relaunch",
      });
      expect(codereviewCalls(fx.harness)).toBe(2);
      expect(await skipRecords(fx)).toHaveLength(0);

      scriptFlow(fx);
      await runBoundary(fx.runtime, {
        relaunch: false,
        launchReason: "relaunch",
      });
      expect(codereviewCalls(fx.harness)).toBe(2);
      expect(await skipRecords(fx)).toHaveLength(1);
    } finally {
      cleanupFlowRepo(fx.repo);
    }
  }, 120_000);
});
