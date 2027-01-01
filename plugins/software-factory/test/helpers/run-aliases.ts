/** Run-alias fixtures generated from the merged process layers. */

import {
  findLaunchRoot,
  loadProcessConfig,
  packageRoot,
} from "../../src/kernel/config.js";
import { requiredAliases } from "../../src/kernel/preflight/required-aliases.js";
import type { ProcessConfig } from "../../src/kernel/types.js";

/** The merged process layer a test repo runs on (fixture default plus override). */
export function testProcess(root: string = packageRoot): ProcessConfig {
  return loadProcessConfig(root);
}

/** The process config for the repo this test is run from. */
export function repoProcess(): ProcessConfig {
  return loadProcessConfig(findLaunchRoot(process.cwd()) ?? packageRoot);
}

/** Every alias name the merged process config requires, via the derivation. */
export function requiredAliasNames(
  process: ProcessConfig = testProcess(),
): string[] {
  return [...requiredAliases(process).keys()];
}

/** Aliases bound to one harness, keyed by the names the process requires. */
export function generatedAliases(
  process: ProcessConfig = testProcess(),
  harness = "fake",
  model: (name: string) => string = (name) => `fake-${name}`,
): Record<string, { harness: string; model: string }> {
  return Object.fromEntries(
    requiredAliasNames(process).map((name) => [
      name,
      { harness, model: model(name) },
    ]),
  );
}

/** One-line YAML alias entries generated from the merged process config. */
export function generatedAliasLines(
  process: ProcessConfig = testProcess(),
  harness = "fake",
  model: (name: string) => string = (name) => `fake-${name}`,
  extras: readonly string[] = [],
): string[] {
  return [
    ...requiredAliasNames(process).map(
      (name) => `  ${name}: { harness: ${harness}, model: ${model(name)} }`,
    ),
    ...extras,
  ];
}
