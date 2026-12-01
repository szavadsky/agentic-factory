/** Charging a record's compaction spend to the role, alias and model rows. */

import type { Usage } from "../../harness/types.js";
import { addUsage, tokenTotal } from "../../harness/usage.js";
import type { StepRecord } from "../types.js";
import { emptyGroup } from "./record.js";
import type {
  AliasMetrics,
  GroupMetrics,
  ModelMetrics,
  RoleMetrics,
} from "./types.js";

function addSpend(entry: GroupMetrics, spend: Usage): void {
  entry.usage = addUsage(entry.usage, spend);
  entry.tokens += tokenTotal(spend);
}

/**
 * Adds a record's compaction spend to its role, alias and model rows: usage
 * and tokens only, never a turn, an unpriced turn or a launch. The alias falls
 * back to the role as in `recordGroups`.
 */
export function recordCompactSpend(
  rec: StepRecord,
  role: string,
  spend: Usage,
  roles: Record<string, RoleMetrics>,
  aliases: Record<string, AliasMetrics>,
  models: Record<string, ModelMetrics>,
): void {
  const roleEntry = roles[role] ?? { role, ...emptyGroup() };
  addSpend(roleEntry, spend);
  roles[role] = roleEntry;
  const alias = rec.alias ?? role;
  const aliasEntry = aliases[alias] ?? { alias, ...emptyGroup() };
  addSpend(aliasEntry, spend);
  aliases[alias] = aliasEntry;
  const model = rec.model?.id ?? "unknown";
  const modelEntry = models[model] ?? { model, ...emptyGroup() };
  addSpend(modelEntry, spend);
  models[model] = modelEntry;
}
