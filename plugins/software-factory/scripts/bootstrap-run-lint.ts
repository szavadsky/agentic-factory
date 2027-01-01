/**
 * Bootstrap run-library lint: every `bootstrap/run/*.yaml` loads through its
 * `extends` chain together with the tree's repo and process layers, and names
 * every alias those flows require. The schema-validation gate does not read
 * the library; this is the pass that does.
 */

import fs from "node:fs";
import path from "node:path";
import { loadConfigs } from "../src/kernel/config.js";
import {
  requiredAliases,
  roleAliasFindings,
} from "../src/kernel/preflight/required-aliases.js";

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
      for (const finding of roleAliasFindings(
        process,
        run.aliases ?? {},
        path.join(dir, name),
      )) {
        problems.push(`${label}: ${finding.key}: ${finding.message}`);
      }
    } catch (error) {
      problems.push(`${label}: ${(error as Error).message}`);
    }
  }
  return problems;
}
