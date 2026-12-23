/**
 * Bootstrap run-library lint: every `bootstrap/run/*.yaml` loads through its
 * `extends` chain together with the tree's repo and process layers, and names
 * every alias those flows require. The schema-validation gate does not read
 * the library; this is the pass that does. `shakedown.yaml` additionally
 * keeps its zero-cost contract (every tier on opencode, free-tier primary,
 * fallbacks on harness-go pool).
 */

import fs from "node:fs";
import path from "node:path";
import { aliasTiers } from "../src/kernel/alias-tiers.js";
import { loadConfigs } from "../src/kernel/config.js";
import { requiredAliases } from "../src/kernel/preflight/required-aliases.js";
import type { AliasConfig } from "../src/kernel/types.js";

/** The names shakedown's zero-cost contract binds its tiers to. */
interface ZeroCostContract {
  harness: string;
  freePool: string;
  fallbackPool: string;
  freeModelPrefix: string;
}

const SHAKEDOWN_ZERO_COST: ZeroCostContract = {
  harness: "opencode",
  freePool: "opencode-go-free",
  fallbackPool: "opencode-harness-go",
  freeModelPrefix: "opencode/",
};

/** Zero-cost problems for one tier of one alias; tier 0 is the primary. */
function tierProblems(
  aliasName: string,
  index: number,
  tier: ReturnType<typeof aliasTiers>[number],
  contract: ZeroCostContract,
): string[] {
  const problems: string[] = [];
  const where = `aliases.${tier.alias} tier ${index}`;
  if (tier.harness !== contract.harness) {
    problems.push(
      `${where}: harness "${tier.harness}" is not ${contract.harness}`,
    );
  }
  if (index === 0) {
    if (tier.subscription !== contract.freePool) {
      problems.push(
        `${where}: subscription "${tier.subscription ?? ""}" is not ${contract.freePool}`,
      );
    }
    if (!tier.model.startsWith(contract.freeModelPrefix)) {
      problems.push(
        `${where}: model "${tier.model}" is not a free-tier ${contract.harness} model`,
      );
    }
  } else if (
    tier.alias === aliasName &&
    tier.subscription !== contract.fallbackPool
  ) {
    problems.push(
      `${where}: subscription "${tier.subscription ?? ""}" is not ${contract.fallbackPool}`,
    );
  }
  return problems;
}

/**
 * Problems with `shakedown.yaml`'s zero-cost contract: every tier runs on
 * the contract harness, the primary (tier 0) is a free-tier model on the
 * free pool, and every later tier of the same alias falls back to the
 * fallback pool.
 */
export function shakedownZeroCostProblems(
  aliases: Record<string, AliasConfig>,
  contract: ZeroCostContract = SHAKEDOWN_ZERO_COST,
): string[] {
  const problems: string[] = [];
  for (const name of Object.keys(aliases)) {
    for (const [index, tier] of aliasTiers(aliases, name).entries()) {
      problems.push(...tierProblems(name, index, tier, contract));
    }
  }
  return problems;
}

/** Every problem in the tree's bootstrap run library; none when it has none. */
export function bootstrapRunProblems(treeRoot: string): string[] {
  const dir = path.join(treeRoot, "bootstrap", "run");
  if (!fs.existsSync(dir)) return [];
  const problems: string[] = [];
  for (const name of fs.readdirSync(dir).sort()) {
    if (!name.endsWith(".yaml")) continue;
    const label = `bootstrap run lint: bootstrap/run/${name}`;
    try {
      const { run, process } = loadConfigs(treeRoot, {
        runConfigPath: path.join(dir, name),
      });
      for (const [alias, ref] of requiredAliases(process, run.aliases)) {
        if (!(alias in (run.aliases ?? {}))) {
          problems.push(
            `${label}: aliases.${alias}: required by ${ref} but missing`,
          );
        }
      }
      if (name === "shakedown.yaml") {
        for (const problem of shakedownZeroCostProblems(run.aliases ?? {})) {
          problems.push(`${label}: ${problem}`);
        }
      }
    } catch (error) {
      problems.push(`${label}: ${(error as Error).message}`);
    }
  }
  return problems;
}
