import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { FakeHarness } from "../../src/harness/fake/index.js";
import type { Harness } from "../../src/harness/types.js";
import { loadConfigs } from "../../src/kernel/config.js";
import { resolveTurn } from "../../src/kernel/flow-context.js";
import type { KernelRuntime } from "../../src/kernel/types.js";
import { treeFile } from "../helpers/run-configs.js";
import { makeTmp } from "../helpers/tmp.js";

const WINDOWS_RUN = "bootstrap/run/windows.yaml";

/**
 * A throwaway tree carrying the checked-in Windows run config and the base it
 * extends: `loadConfigs` reads the `extends` chain from the file's own
 * directory, so the copy is what the loader validates.
 */
function windowsTree(): string {
  const tree = makeTmp("factory-windows-chains-");
  for (const name of ["base.yaml", "windows.yaml"]) {
    const source = treeFile(`bootstrap/run/${name}`);
    if (!source) throw new Error(`bootstrap/run/${name} is not in the tree`);
    const target = path.join(tree, "bootstrap/run", name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(source, target);
  }
  return tree;
}

/** A runtime whose every declared harness id is fake: the chain is config, not a live CLI. */
function runtimeFor(configs: ReturnType<typeof loadConfigs>): KernelRuntime {
  const harnesses = new Map<string, Harness>(
    Object.keys(configs.run.harnesses ?? {}).map((id) => [
      id,
      new FakeHarness({ id }),
    ]),
  );
  return {
    paths: {},
    configs,
    harnesses,
    prompts: {},
    exhaustedPools: new Map(),
  } as unknown as KernelRuntime;
}

describe("bootstrap/run/windows.yaml alias chains", () => {
  it("ends every alias chain on the native omp harness", () => {
    const tree = windowsTree();
    const configs = loadConfigs(tree, {
      runConfigPath: path.join(tree, WINDOWS_RUN),
    });
    const runtime = runtimeFor(configs);
    const aliases = Object.keys(configs.run.aliases);
    expect(aliases.length).toBeGreaterThan(0);
    for (const alias of aliases) {
      const chain = resolveTurn(runtime, alias, alias).tiers.map(
        (tier) => tier.harness.id,
      );
      expect(chain.at(-1), `${alias}: ${chain.join(" -> ")}`).toBe("omp");
    }
  });
});
