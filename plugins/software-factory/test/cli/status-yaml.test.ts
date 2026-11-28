import { describe, expect, it } from "bun:test";
import yaml from "yaml";
import { dispatch, type CliDeps } from "../../src/cli/dispatch.js";
import { statusSchema } from "../../src/kernel/status-schema.js";
import { loadConfigs, resolveGoalPaths } from "../../src/kernel/config.js";
import { STATUS_REL_PATH, writeStatus } from "../../src/kernel/status.js";
import { createArtifactStore } from "../../src/kernel/store-backend.js";
import { testPriceSource } from "../helpers/price-source.js";
import { cleanupFlowRepo, setupFlowRepo } from "../kernel/s2-helpers.js";

async function run(
  args: string[],
  deps: CliDeps = {},
): Promise<{
  code: number;
  out: string;
  err: string;
}> {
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

describe("factory status --yaml", () => {
  it("prints the same snapshot as --json under the published schema", async () => {
    const goal = setupFlowRepo({ goal: "demo" });
    try {
      const deps = { priceSource: testPriceSource(goal.repo.dir) };
      const json = await run(
        ["status", "--repo", goal.repo.dir, "--goal", "demo", "--json"],
        deps,
      );
      const yamlRun = await run(
        ["status", "--repo", goal.repo.dir, "--goal", "demo", "--yaml"],
        deps,
      );
      expect(json.code).toBe(0);
      expect(yamlRun.code).toBe(0);
      expect(yamlRun.err).toBe("");
      const document = statusSchema.parse(JSON.parse(json.out));
      const parsedYaml = statusSchema.parse(yaml.parse(yamlRun.out));
      // Each derivation stamps its own write time; every other field must agree.
      expect({ ...parsedYaml, updatedAt: "" }).toEqual({
        ...document,
        updatedAt: "",
      });
    } finally {
      cleanupFlowRepo(goal.repo);
    }
  }, 30_000);

  it("prints the stored snapshot as YAML without deriving a new one", async () => {
    const goal = setupFlowRepo({ goal: "demo" });
    try {
      const configs = loadConfigs(goal.repo.dir);
      const paths = resolveGoalPaths(configs, goal.repo.dir, "demo");
      const store = createArtifactStore(paths, configs.process.taskTypes);
      await writeStatus({
        store,
        flows: configs.process.flows,
        priceIds: configs.run.priceIds,
        priceSource: testPriceSource(goal.repo.dir),
      });
      const stored = await store.readFile(STATUS_REL_PATH);
      if (stored === null) throw new Error("writeStatus left no status.json");
      const written = statusSchema.parse(JSON.parse(stored));
      // A fixed stamp proves the command prints the stored file, not a new derivation.
      const stamped = { ...written, updatedAt: "2000-01-01T00:00:00.000Z" };
      await store.writeFile(
        STATUS_REL_PATH,
        `${JSON.stringify(stamped, null, 2)}\n`,
      );
      const result = await run([
        "status",
        "--repo",
        goal.repo.dir,
        "--goal",
        "demo",
        "--yaml",
      ]);
      expect(result.code).toBe(0);
      expect(result.err).toBe("");
      expect(statusSchema.parse(yaml.parse(result.out))).toEqual(stamped);
    } finally {
      cleanupFlowRepo(goal.repo);
    }
  }, 30_000);

  it("refuses both machine formats at once", async () => {
    const goal = setupFlowRepo({ goal: "demo" });
    try {
      const result = await run([
        "status",
        "--repo",
        goal.repo.dir,
        "--goal",
        "demo",
        "--json",
        "--yaml",
      ]);
      expect(result.code).toBe(1);
      expect(result.err).toContain("either --json or --yaml");
    } finally {
      cleanupFlowRepo(goal.repo);
    }
  }, 30_000);

  it("prints the human view without a machine flag", async () => {
    const goal = setupFlowRepo({ goal: "demo" });
    try {
      const result = await run([
        "status",
        "--repo",
        goal.repo.dir,
        "--goal",
        "demo",
      ]);
      expect(result.code).toBe(0);
      expect(result.out).toContain("goal demo:");
      expect(result.out).toContain("last summary: none");
    } finally {
      cleanupFlowRepo(goal.repo);
    }
  }, 30_000);
});
