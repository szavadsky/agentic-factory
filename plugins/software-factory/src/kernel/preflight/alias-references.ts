/** Alias references derived from the fully merged process config. */

import { resolveRoleAlias } from "../role-alias.js";
import { BUILTIN_INGESTION_IDS } from "../types.js";
import type { Finding } from "../findings.js";
import type {
  AliasConfig,
  BuiltinIngestionId,
  ProcessConfig,
  RoleAliasRef,
} from "../types.js";
import type { AliasReference, AliasReferenceKind } from "./types.js";

function stepReference(
  step: RoleAliasRef,
  ref: string,
  kind: AliasReferenceKind,
  aliases: Record<string, AliasConfig> | undefined,
  context: { flow?: string; boundaryStep?: string } = {},
): AliasReference {
  const alias = aliases
    ? resolveRoleAlias(step, aliases)
    : (step.alias ?? step.role);
  return {
    alias,
    ...(step.role !== undefined ? { role: step.role } : {}),
    ref,
    kind,
    ...context,
  };
}

function boundaryReferences(
  process: ProcessConfig,
  aliases: Record<string, AliasConfig> | undefined,
): AliasReference[] {
  const refs: AliasReference[] = [];
  for (const [step, spec] of Object.entries(process.boundary ?? {})) {
    if (!spec) continue;
    refs.push(
      stepReference(spec, `boundary step "${step}"`, "boundary", aliases, {
        boundaryStep: step,
      }),
    );
  }
  return refs;
}

function architectureReferences(
  process: ProcessConfig,
  aliases: Record<string, AliasConfig> | undefined,
): AliasReference[] {
  const refs: AliasReference[] = [];
  for (const alias of process.architecture?.reviewers ?? []) {
    refs.push({
      alias,
      ref: "architecture reviewer",
      kind: "architecture-reviewer",
    });
  }
  for (const flow of process.architecture?.flows ?? []) {
    for (const step of flow.steps ?? []) {
      refs.push(
        stepReference(
          step,
          `architecture flow step "${step.id}"`,
          "architecture-flow-step",
          aliases,
        ),
      );
    }
  }
  return refs;
}

function pmReferences(
  process: ProcessConfig,
  aliases: Record<string, AliasConfig> | undefined,
): AliasReference[] {
  const refs: AliasReference[] = [];
  for (const step of process.pm?.steps ?? []) {
    refs.push(
      stepReference(step, `pm flow step "${step.id}"`, "pm-step", aliases),
    );
  }
  return refs;
}

function flowReferences(
  process: ProcessConfig,
  aliases: Record<string, AliasConfig> | undefined,
): AliasReference[] {
  const refs: AliasReference[] = [];
  for (const [name, flow] of Object.entries(process.flows ?? {})) {
    for (const step of flow.steps ?? []) {
      const ref = `flow "${name}" step "${step.id}"`;
      refs.push(stepReference(step, ref, "flow-step", aliases, { flow: name }));
      for (const alternate of step.alternates ?? []) {
        refs.push({
          alias: alternate,
          ref: `${ref} alternates`,
          kind: "flow-step-alternates",
          flow: name,
        });
      }
      if (step.escalation) {
        refs.push({
          alias: step.escalation.alias,
          ref: `${ref} escalation`,
          kind: "flow-step-escalation",
          flow: name,
        });
      }
      if (step.followUp?.mode === "different-model" && step.followUp.alias) {
        refs.push({
          alias: step.followUp.alias,
          ref: `${ref} follow-up`,
          kind: "flow-step-follow-up",
          flow: name,
        });
      }
    }
    const settler = flow["stopped-task-settler"]?.alias;
    if (settler !== undefined) {
      refs.push({
        alias: settler,
        ref: `flow "${name}" stopped-task-settler`,
        kind: "flow-settler",
        flow: name,
      });
    }
  }
  return refs;
}

function ingestionReferences(
  process: ProcessConfig,
  aliases: Record<string, AliasConfig> | undefined,
): AliasReference[] {
  const refs: AliasReference[] = [];
  for (const step of process.ingestion ?? []) {
    if (BUILTIN_INGESTION_IDS.includes(step.id as BuiltinIngestionId)) continue;
    refs.push(
      stepReference(
        step,
        `ingestion step "${step.id}"`,
        "ingestion-step",
        aliases,
      ),
    );
  }
  return refs;
}

/**
 * Every alias/role reference in the fully merged process config, each with the
 * step, flow or field that names it: every boundary entry, architecture
 * reviewer, architecture-flow step, PM step, task-flow step, alternate,
 * escalation, different-model follow-up, flow-level stopped-task-settler alias
 * and non-built-in ingestion step.
 */
export function aliasReferences(
  process: ProcessConfig,
  aliases?: Record<string, AliasConfig>,
): AliasReference[] {
  return [
    ...boundaryReferences(process, aliases),
    ...architectureReferences(process, aliases),
    ...pmReferences(process, aliases),
    ...flowReferences(process, aliases),
    ...ingestionReferences(process, aliases),
  ];
}

/**
 * Exactly the aliases process config names, each with the first step that
 * names it. Without a run config a step resolves to its declared default
 * alias, or its role when it has no default. With a run config, run.yaml's
 * role wins, else the declared default.
 */
export function requiredAliases(
  process: ProcessConfig,
  aliases?: Record<string, AliasConfig>,
): Map<string, string> {
  const refs = new Map<string, string>();
  for (const reference of aliasReferences(process, aliases)) {
    if (reference.alias !== undefined && !refs.has(reference.alias)) {
      refs.set(reference.alias, reference.ref);
    }
  }
  return refs;
}

/** Aliases the process config names but the run config lacks; only active references block. */
export function requiredAliasFindings(
  process: ProcessConfig,
  aliases: Record<string, AliasConfig>,
  file: string,
  activeRefs: ReadonlySet<string>,
): Finding[] {
  const missing = new Map<string, { ref: string; active: boolean }>();
  for (const reference of aliasReferences(process, aliases)) {
    if (reference.alias === undefined || aliases[reference.alias]) continue;
    const active = activeRefs.has(reference.ref);
    const existing = missing.get(reference.alias);
    if (!existing) {
      missing.set(reference.alias, { ref: reference.ref, active });
    } else if (active && !existing.active) {
      missing.set(reference.alias, { ref: reference.ref, active: true });
    }
  }
  const findings: Finding[] = [];
  for (const [alias, { ref, active }] of missing) {
    findings.push({
      file,
      key: `aliases.${alias}`,
      message: `required by ${ref} but missing`,
      scope: active ? "blocking" : "warning",
    });
  }
  return findings;
}

/**
 * A step naming a role whose default alias is also undefined fails loudly
 * when run.yaml defines neither: resolution would otherwise surface mid-turn.
 * When activeRefs is given, findings for steps outside it are warnings.
 */
export function roleAliasFindings(
  process: ProcessConfig,
  aliases: Record<string, AliasConfig>,
  file: string,
  activeRefs?: ReadonlySet<string>,
): Finding[] {
  const findings: Finding[] = [];
  for (const reference of aliasReferences(process, aliases)) {
    if (reference.role === undefined || reference.alias !== undefined) continue;
    findings.push({
      file,
      key: `role.${reference.role}`,
      message: `${reference.ref}: role "${reference.role}" is not defined in run.yaml and the step declares no default alias`,
      ...(activeRefs && !activeRefs.has(reference.ref)
        ? { scope: "warning" as const }
        : { scope: "blocking" as const }),
    });
  }
  return findings;
}
