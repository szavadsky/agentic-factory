/**
 * Role-alias resolution: the one choke point every step's alias passes
 * through. A step names a per-agent `role` (the run-config alias key an
 * operator rebinds) and a declared default `alias` it runs on when run.yaml
 * does not define the role. A step without a role runs on its alias, as
 * before. No second naming scheme: the role is a run-config alias name.
 */

import type { RoleAliasRef } from "./types.js";

/**
 * The run-config alias a step actually runs on: its role when run.yaml
 * defines the role, else its declared default alias. `undefined` when the
 * step names neither, or only a role run.yaml does not define.
 */
export function resolveRoleAlias(
  step: RoleAliasRef,
  aliases: Record<string, unknown>,
): string | undefined {
  if (step.role && step.role in aliases) return step.role;
  return step.alias;
}
