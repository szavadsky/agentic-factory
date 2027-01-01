/** The aliases process config requires, and the roles it rejects. */

import { resolveRoleAlias } from "../role-alias.js";
import { addPrompt, DEFAULT_REPAIR_PROMPT } from "../prompt-flow-names.js";
import {
  KERNEL_MESSAGE_PROMPTS,
  KERNEL_TURN_PROMPTS,
} from "../prompt-dry-run-names.js";
import {
  BOUNDARY_STEPS,
  BUILTIN_INGESTION_IDS,
  DEFAULT_HIERARCHY_DEPTH,
} from "../types.js";
import type { Finding } from "../findings.js";
import type {
  AliasConfig,
  BuiltinIngestionId,
  FlowDefinition,
  ProcessConfig,
  RoleAliasRef,
} from "../types.js";
import type { RequiredPrompt } from "./types.js";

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

/** A step-shaped config entry: who runs it and what it renders. */
type ConfiguredStep = RoleAliasRef & {
  prompt?: string;
  repairPrompt?: string;
  unfinishedPrompt?: string;
};

/** Every step-shaped config entry, with the ref naming it for a finding. */
function eachStep(
  process: ProcessConfig,
  visit: (step: ConfiguredStep, ref: string) => void,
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
 * Every prompt a launch can render for a turn, each with what names it and
 * whether it is active: the configured steps, the architecture and hierarchy
 * turns their settings leave on, the turns kernel code selects itself, and the
 * kernel-sent message templates. When activeRefs is given, a prompt is active
 * if any active step names it; kernel and special prompts are always active.
 */
export function requiredPrompts(
  process: ProcessConfig,
  activeRefs?: ReadonlySet<string>,
): Map<string, RequiredPrompt> {
  const refs = new Map<string, RequiredPrompt>();
  const note = (name: string, ref: string, active: boolean): void => {
    const existing = refs.get(name);
    if (existing) {
      if (!existing.active && active) refs.set(name, { ref, active });
    } else {
      refs.set(name, { ref, active });
    }
  };
  const repair = process.repairPrompt ?? DEFAULT_REPAIR_PROMPT;
  const add = (
    step: ConfiguredStep,
    ref: string,
    alwaysActive = false,
  ): void => {
    // A script-only step renders nothing.
    if (step.prompt === undefined) return;
    const names = new Set<string>();
    addPrompt(
      names,
      step.prompt,
      step.repairPrompt ?? repair,
      step.unfinishedPrompt,
    );
    const active = alwaysActive || !activeRefs || activeRefs.has(ref);
    for (const name of names) note(name, ref, active);
  };
  eachStep(process, add);
  const { planReview, planReturn, architectReturn } = process.architecture;
  add(planReview, "architecture planReview", true);
  if (planReturn && architectReturn !== "never") {
    add(planReturn, "architecture planReturn", true);
  }
  const hierarchical =
    (process.hierarchy?.depth ?? DEFAULT_HIERARCHY_DEPTH) !== 1;
  if (hierarchical && process.hierarchy) {
    add(process.hierarchy.subarchitect, "hierarchy subarchitect", true);
  }
  for (const name of KERNEL_TURN_PROMPTS) {
    note(name, "kernel turn", true);
  }
  for (const name of KERNEL_MESSAGE_PROMPTS) {
    note(name, "kernel message", true);
  }
  return refs;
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
        ...(activeRefs && !activeRefs.has(ref)
          ? { scope: "warning" as const }
          : { scope: "blocking" as const }),
      });
    }
  });
  return findings;
}
