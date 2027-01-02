/** The prompts process config requires; alias references live in alias-references.ts. */

import { allFlowSteps } from "../flow-steps.js";
import { addPrompt, DEFAULT_REPAIR_PROMPT } from "../prompt-flow-names.js";
import {
  KERNEL_MESSAGE_PROMPTS,
  KERNEL_TURN_PROMPTS,
} from "../prompt-dry-run-names.js";
import { BUILTIN_INGESTION_IDS, DEFAULT_HIERARCHY_DEPTH } from "../types.js";
import type {
  BuiltinIngestionId,
  ProcessConfig,
  RoleAliasRef,
} from "../types.js";
import type { RequiredPrompt } from "./types.js";

export { requiredAliases, roleAliasFindings } from "./alias-references.js";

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
  for (const [step, spec] of Object.entries(process.boundary ?? {})) {
    if (spec) visit(spec, `boundary step "${step}"`);
  }
  for (const flow of process.architecture?.flows ?? []) {
    for (const step of flow.steps ?? []) {
      visit(step, `architecture flow step "${step.id}"`);
    }
  }
  for (const step of process.pm?.steps ?? []) {
    visit(step, `pm flow step "${step.id}"`);
  }
  for (const [name, flow] of Object.entries(process.flows ?? {})) {
    for (const step of allFlowSteps(flow)) {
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
