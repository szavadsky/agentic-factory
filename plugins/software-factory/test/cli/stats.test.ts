import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { dispatch, type CliDeps } from "../../src/cli/dispatch.js";
import {
  loadConfigs,
  resolveArtifactRoot,
  resolveGoalPaths,
} from "../../src/kernel/config.js";
import type { GoalStats } from "../../src/kernel/stats-types.js";
import { createArtifactStore } from "../../src/kernel/store-backend.js";
import type { Usage } from "../../src/harness/types.js";
import { testPriceSource } from "../helpers/price-source.js";
import { task } from "../kernel/helpers.js";
import {
  cleanupFlowRepo,
  outcome,
  setupFlowRepo,
} from "../kernel/s2-helpers.js";

function usage(costUsd: number, input: number, output: number): Usage {
  return {
    in: input,
    cacheRead: 0,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    out: output,
    reasoningOut: 0,
    costUsd,
  };
}

async function run(
  args: string[],
  deps: CliDeps = {},
): Promise<{ code: number; out: string; err: string }> {
  const logs: string[] = [];
  const errors: string[] = [];
  const originalLog = console.log;
  const originalError = console.error;
  console.log = (...parts: unknown[]) => {
    logs.push(parts.map(String).join(" "));
  };
  console.error = (...parts: unknown[]) => {
    errors.push(parts.map(String).join(" "));
  };
  try {
    const code = await dispatch(args, deps);
    return { code, out: logs.join("\n"), err: errors.join("\n") };
  } finally {
    console.log = originalLog;
    console.error = originalError;
  }
}

/** One store per goal, from the repo config; used to seed records. */
function storeFor(repoDir: string, goal: string) {
  const configs = loadConfigs(repoDir);
  const paths = resolveGoalPaths(configs, repoDir, goal);
  return createArtifactStore(paths, configs.process.taskTypes);
}

describe("factory stats", () => {
  it("reports turns, tokens, cost and waste per goal", async () => {
    const goal = setupFlowRepo({ goal: "demo" });
    const deps = { priceSource: testPriceSource(goal.repo.dir) };
    try {
      const demoStore = storeFor(goal.repo.dir, "demo");
      await demoStore.ensureLayout();
      await demoStore.writeTask(task("alpha"));
      await demoStore.appendRecord(
        {
          iteration: 1,
          step: "implement",
          round: 1,
          actor: "agent",
          alias: "implementer",
          model: { id: "fake-impl" },
          slug: "alpha",
        },
        {
          usage: usage(0.25, 100, 50),
          edits: { files: 1, added: 2, removed: 1 },
          outcome: outcome({ status: "failed", summary: "gave up" }),
        },
      );
      await demoStore.appendRecord(
        {
          iteration: 1,
          step: "review",
          round: 1,
          actor: "agent",
          alias: "reviewer",
          model: { id: "unpriced" },
          slug: "alpha",
        },
        {
          usage: usage(0, 7, 3),
          outcome: outcome({ verdict: "approve" }),
        },
      );

      const otherRoot = resolveArtifactRoot(
        loadConfigs(goal.repo.dir),
        goal.repo.dir,
      );
      fs.mkdirSync(path.join(otherRoot, "other"), { recursive: true });
      fs.writeFileSync(
        path.join(otherRoot, "other", "intent.md"),
        "# Other\n",
        "utf8",
      );
      const otherStore = storeFor(goal.repo.dir, "other");
      await otherStore.ensureLayout();
      await otherStore.appendRecord(
        {
          iteration: 1,
          step: "implement",
          round: 1,
          actor: "agent",
          alias: "implementer",
          model: { id: "fake-impl" },
          slug: "beta",
        },
        {
          usage: usage(0.1, 10, 5),
          outcome: outcome({ summary: "done" }),
        },
      );

      const json = await run(
        ["stats", "--repo", goal.repo.dir, "--json"],
        deps,
      );
      expect(json.code).toBe(0);
      expect(json.err).toBe("");
      const rows = JSON.parse(json.out) as GoalStats[];
      expect(rows.map((row) => row.goal)).toEqual(["demo", "other"]);
      const demo = rows.find((row) => row.goal === "demo")!;
      expect(demo).toMatchObject({
        status: "active",
        iteration: 1,
        turns: 2,
        tokens: 160,
        cost: { harnessCostUsd: 0.25, listCostUsd: null, unpricedTurns: 1 },
        waste: { turns: 1 },
      });
      expect(demo.waste.counts.implementerFailure).toBe(1);
      expect(rows.find((row) => row.goal === "other")!.waste.turns).toBe(0);

      const one = await run(
        ["stats", "--repo", goal.repo.dir, "--goal", "demo"],
        deps,
      );
      expect(one.code).toBe(0);
      expect(one.out).toContain("demo: active, iteration 1");
      expect(one.out).toContain("2 turn(s)");
      expect(one.out).toContain("160 token(s)");
      expect(one.out).toContain("harness $0.2500");
      expect(one.out).toContain("1 unpriced turn(s)");
      expect(one.out).toContain("waste 1 turn(s) (implementerFailure 1)");
      expect(one.out).not.toContain("other:");
    } finally {
      cleanupFlowRepo(goal.repo);
    }
  }, 30_000);

  it("fails loudly for a goal with no artifact directory", async () => {
    const goal = setupFlowRepo({ goal: "demo" });
    try {
      const result = await run([
        "stats",
        "--repo",
        goal.repo.dir,
        "--goal",
        "ghost",
      ]);
      expect(result.code).toBe(1);
      expect(result.err).toContain('goal "ghost" has no directory');
    } finally {
      cleanupFlowRepo(goal.repo);
    }
  }, 30_000);

  it("prints an empty report when the artifact root holds no goal", async () => {
    const goal = setupFlowRepo({ goal: "demo" });
    try {
      fs.rmSync(goal.goalDir, { recursive: true, force: true });
      const result = await run(["stats", "--repo", goal.repo.dir]);
      expect(result.code).toBe(0);
      expect(result.out).toContain("stats: no goals under");
    } finally {
      cleanupFlowRepo(goal.repo);
    }
  }, 30_000);
});
