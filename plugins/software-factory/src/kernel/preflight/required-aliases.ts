/** The aliases process config requires, and the roles it rejects. */

import { resolveRoleAlias } from "../role-alias.js";
import { BOUNDARY_STEPS, BUILTIN_INGESTION_IDS } from "../types.js";
import type { Finding } from "../findings.js";
import type {
  AliasConfig,
  BuiltinIngestionId,
  FlowDefinition,
  ProcessConfig,
  RoleAliasRef,
} from "../types.js";

/**
 * Exactly the aliases process config names, each with the step that names it:
 * every boundary step, every architecture reviewer, every architecture and PM
 * flow step, every flow step, every step alternate and every different-model
 * follow-up. A step's own alias is its resolved role alias when the run
 * config is given: run.yaml's role wins, else the declared default. Nothing
 * is derived from a role name, so a renamed alias is the only requirement.
 */
/** Every alias one flow names, with its step context. */
function noteFlowAliases(
  note: (alias: string, ref: string) => void,
  name: string,
  flow: FlowDefinition,
  aliases?: Record<string, AliasConfig>,
): void {
  for (const step of flow.steps) {
    const resolved = aliases ? resolveRoleAlias(step, aliases) : step.alias;
    if (resolved) note(resolved, `flow "${name}" step "${step.id}"`);
    for (const alternate of step.alternates ?? []) {
      note(alternate, `flow "${name}" step "${step.id}" alternates`);
    }
    if (step.escalation)
      note(
        step.escalation.alias,
        `flow "${name}" step "${step.id}" escalation`,
      );
    if (step.followUp?.mode === "different-model" && step.followUp.alias) {
      note(step.followUp.alias, `flow "${name}" step "${step.id}" follow-up`);
    }
  }
}

/** Every alias the architecture flow names, with its step context. */
function noteArchitectureAliases(
  note: (alias: string, ref: string) => void,
  process: ProcessConfig,
  aliases?: Record<string, AliasConfig>,
): void {
  for (const alias of process.architecture.reviewers) {
    note(alias, "architecture reviewer");
  }
  for (const flow of process.architecture.flows ?? []) {
    for (const step of flow.steps) {
      const resolved = aliases ? resolveRoleAlias(step, aliases) : step.alias;
      if (resolved) note(resolved, `architecture flow step "${step.id}"`);
    }
  }
}

/** Every alias a config-only PM flow step names. */
function notePmAliases(
  note: (alias: string, ref: string) => void,
  process: ProcessConfig,
  aliases?: Record<string, AliasConfig>,
): void {
  for (const step of process.pm?.steps ?? []) {
    const resolved = aliases ? resolveRoleAlias(step, aliases) : step.alias;
    if (resolved) note(resolved, `pm flow step "${step.id}"`);
  }
}

/** Every alias a non-built-in ingestion step names. */
function noteIngestionAliases(
  note: (alias: string, ref: string) => void,
  process: ProcessConfig,
  aliases?: Record<string, AliasConfig>,
): void {
  for (const step of process.ingestion ?? []) {
    if (!BUILTIN_INGESTION_IDS.includes(step.id as BuiltinIngestionId)) {
      const resolved = aliases ? resolveRoleAlias(step, aliases) : step.alias;
      note(resolved ?? "pm", `ingestion step "${step.id}"`);
    }
  }
}

export function requiredAliases(
  process: ProcessConfig,
  aliases?: Record<string, AliasConfig>,
): Map<string, string> {
  const refs = new Map<string, string>();
  const note = (alias: string, ref: string): void => {
    if (!refs.has(alias)) refs.set(alias, ref);
  };
  for (const step of BOUNDARY_STEPS) {
    const spec = process.boundary[step];
    const resolved = aliases ? resolveRoleAlias(spec, aliases) : spec.alias;
    if (resolved) note(resolved, `boundary step "${step}"`);
  }
  noteArchitectureAliases(note, process, aliases);
  notePmAliases(note, process, aliases);
  for (const [name, flow] of Object.entries(process.flows)) {
    noteFlowAliases(note, name, flow, aliases);
  }
  noteIngestionAliases(note, process, aliases);
  return refs;
}

/** Every step-shaped config entry, with the ref naming it for a finding. */
function eachStep(
  process: ProcessConfig,
  visit: (step: RoleAliasRef, ref: string) => void,
): void {
  for (const step of BOUNDARY_STEPS) {
    visit(process.boundary[step], `boundary step "${step}"`);
  }
  for (const flow of process.architecture.flows ?? []) {
    for (const step of flow.steps) {
      visit(step, `architecture flow step "${step.id}"`);
    }
  }
  for (const step of process.pm?.steps ?? []) {
    visit(step, `pm flow step "${step.id}"`);
  }
  for (const [name, flow] of Object.entries(process.flows)) {
    for (const step of flow.steps) {
      visit(step, `flow "${name}" step "${step.id}"`);
    }
  }
  for (const step of process.ingestion ?? []) {
    if (!BUILTIN_INGESTION_IDS.includes(step.id as BuiltinIngestionId)) {
      visit(step, `ingestion step "${step.id}"`);
    }
  }
}

/**
 * A step naming a role whose default alias is also undefined fails loudly
 * when run.yaml defines neither: resolution would otherwise surface mid-turn.
 */
export function roleAliasFindings(
  process: ProcessConfig,
  aliases: Record<string, AliasConfig>,
  file: string,
): Finding[] {
  const findings: Finding[] = [];
  eachStep(process, (step, ref) => {
    if (
      step.role &&
      !(step.role in aliases) &&
      !resolveRoleAlias(step, aliases)
    ) {
      findings.push({
        file,
        key: `role.${step.role}`,
        message: `${ref}: role "${step.role}" is not defined in run.yaml and the step declares no default alias`,
      });
    }
  });
  return findings;
}
