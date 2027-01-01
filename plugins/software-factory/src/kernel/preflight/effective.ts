/**
 * The roles the effective config actually needs, and the static (no-probe)
 * usability of each needed alias's legs. A step turned off by config needs
 * nothing; aliases named only by alternates, escalations or follow-ups are
 * secondary and never refuse a launch alone.
 */
import type { Finding } from "../findings.js";
import { resolveRoleAlias } from "../role-alias.js";
import {
  BOUNDARY_STEPS,
  BUILTIN_INGESTION_IDS,
  type AliasConfig,
  type BuiltinIngestionId,
  type ConfigBundle,
  type FlowStep,
  type ProcessConfig,
  type SlowFastMode,
} from "../types.js";
import type {
  AliasStaticLegs,
  EffectiveFlow,
  StaticRoleResult,
} from "./types.js";

function configuredMode(
  run: ConfigBundle["run"],
  resolved: SlowFastMode | undefined,
): SlowFastMode {
  if (resolved !== undefined) return resolved;
  const configured = run.slowFastGate?.mode;
  if (configured === undefined) return "off";
  if (typeof configured === "string") return configured;
  return configured.some((mode) => mode !== "off") ? "steer" : "off";
}

/** The tester turn runs only while the slow/fast mode is not `off` and slow work can exist. */
function testerRuns(
  configs: ConfigBundle,
  resolved: SlowFastMode | undefined,
): boolean {
  if (configuredMode(configs.run, resolved) === "off") return false;
  const slowGate = configs.repo.gates.some((gate) => gate.tier === "slow");
  if (slowGate || configs.run.slowFastGate?.slow?.prompt !== undefined)
    return true;
  // With no configured gates the infra step may still discover slow ones.
  return configs.repo.gates.length === 0;
}

/** The boundary packprep turn is skipped when every architecture flow prepares its own pack. */
function packprepRuns(process: ProcessConfig): boolean {
  const flows = process.architecture.flows ?? [];
  if (flows.length === 0) return true;
  return !flows.every((flow) =>
    flow.steps.some((step) => step.preparesPack === true),
  );
}

/**
 * Task flows the launch can actually run: configured flows named by live task
 * files or configured task types.
 */
function activeTaskFlows(
  process: ProcessConfig,
  taskFlows?: ReadonlySet<string>,
): Set<string> {
  const names = new Set<string>();
  for (const name of taskFlows ?? []) {
    if (Object.hasOwn(process.flows, name)) names.add(name);
  }
  for (const type of Object.values(process.taskTypes)) {
    if (Object.hasOwn(process.flows, type.flow)) names.add(type.flow);
  }
  return names;
}

type NoteAlias = (alias: string | undefined, ref: string) => void;

function noteBoundary(
  configs: ConfigBundle,
  slowFastMode: SlowFastMode | undefined,
  note: NoteAlias,
): void {
  for (const step of BOUNDARY_STEPS) {
    if (step === "tester" && !testerRuns(configs, slowFastMode)) continue;
    if (step === "packprep" && !packprepRuns(configs.process)) continue;
    const spec = configs.process.boundary[step];
    note(
      resolveRoleAlias(spec, configs.run.aliases) ?? spec.alias,
      `boundary step "${step}"`,
    );
  }
}

function noteArchitecture(
  process: ProcessConfig,
  aliases: ConfigBundle["run"]["aliases"],
  note: NoteAlias,
): void {
  for (const alias of process.architecture.reviewers) {
    note(alias, "architecture reviewer");
  }
  for (const flow of process.architecture.flows ?? []) {
    for (const step of flow.steps) {
      note(
        resolveRoleAlias(step, aliases),
        `architecture flow step "${step.id}"`,
      );
    }
  }
}

function notePm(
  process: ProcessConfig,
  aliases: ConfigBundle["run"]["aliases"],
  note: NoteAlias,
): void {
  for (const step of process.pm?.steps ?? []) {
    note(resolveRoleAlias(step, aliases), `pm flow step "${step.id}"`);
  }
}

function noteTaskFlows(
  process: ProcessConfig,
  aliases: ConfigBundle["run"]["aliases"],
  note: NoteAlias,
  taskFlows?: ReadonlySet<string>,
): void {
  const flows = activeTaskFlows(process, taskFlows);
  for (const [name, flow] of Object.entries(process.flows)) {
    if (!flows.has(name)) continue;
    for (const step of flow.steps) {
      note(resolveRoleAlias(step, aliases), `flow "${name}" step "${step.id}"`);
    }
  }
}

function noteIngestion(
  process: ProcessConfig,
  aliases: ConfigBundle["run"]["aliases"],
  note: NoteAlias,
): void {
  for (const step of process.ingestion ?? []) {
    if (BUILTIN_INGESTION_IDS.includes(step.id as BuiltinIngestionId)) continue;
    note(
      resolveRoleAlias(step, aliases) ?? "pm",
      `ingestion step "${step.id}"`,
    );
  }
}

/**
 * The roles the effective config needs: primary aliases of active boundary,
 * architecture, PM, task-flow and ingestion steps, including flows named by
 * live task files. Alternates, escalations and follow-ups are excluded, as are
 * steps switched off by config.
 */
export function effectiveFlow(
  configs: ConfigBundle,
  slowFastMode?: SlowFastMode,
  taskFlows?: ReadonlySet<string>,
): EffectiveFlow {
  const { process, run } = configs;
  const needed = new Map<string, string>();
  const activeRefs = new Set<string>();
  const note: NoteAlias = (alias, ref) => {
    activeRefs.add(ref);
    if (alias !== undefined && !needed.has(alias)) needed.set(alias, ref);
  };
  noteBoundary(configs, slowFastMode, note);
  noteArchitecture(process, run.aliases, note);
  notePm(process, run.aliases, note);
  noteTaskFlows(process, run.aliases, note, taskFlows);
  noteIngestion(process, run.aliases, note);
  return {
    needed,
    activeRefs,
  };
}

function noteStepRetryAliases(
  aliases: Set<string>,
  step: FlowStep,
  runAliases: ConfigBundle["run"]["aliases"],
): void {
  if (resolveRoleAlias(step, runAliases) === undefined) return;
  for (const alternate of step.alternates ?? []) aliases.add(alternate);
  if (step.escalation) aliases.add(step.escalation.alias);
  if (step.followUp?.mode === "different-model" && step.followUp.alias) {
    aliases.add(step.followUp.alias);
  }
}

function addActiveFlowRetryAliases(
  aliases: Set<string>,
  configs: ConfigBundle,
  taskFlows?: ReadonlySet<string>,
): void {
  const flows = activeTaskFlows(configs.process, taskFlows);
  for (const [name, flow] of Object.entries(configs.process.flows)) {
    if (!flows.has(name)) continue;
    for (const step of flow.steps) {
      noteStepRetryAliases(aliases, step, configs.run.aliases);
    }
  }
}

function aliasLadderRefs(alias: AliasConfig): string[] {
  return [
    ...(alias.escalateTo !== undefined ? [alias.escalateTo] : []),
    ...(alias.fallbacks ?? []).flatMap((fallback) =>
      "alias" in fallback ? [fallback.alias] : [],
    ),
  ];
}

function addAliasLadderRetryAliases(
  aliases: Set<string>,
  configs: ConfigBundle,
): void {
  const pending = [...aliases];
  while (pending.length > 0) {
    const name = pending.pop();
    if (name === undefined) continue;
    const alias = configs.run.aliases[name];
    if (!alias) continue;
    for (const ref of aliasLadderRefs(alias)) {
      if (aliases.has(ref)) continue;
      aliases.add(ref);
      pending.push(ref);
    }
  }
}

/**
 * Aliases whose preflight probe faults the launch retries under the fault
 * policy: the effective flow's aliases plus the alternates, different-model
 * follow-ups and escalations of its active task-flow steps, closed over alias
 * ladder references. Off-step and unused aliases stay out so their outages
 * consume no launch wait budget.
 */
export function effectiveRetryAliases(
  configs: ConfigBundle,
  slowFastMode?: SlowFastMode,
  taskFlows?: ReadonlySet<string>,
): Set<string> {
  const { needed } = effectiveFlow(configs, slowFastMode, taskFlows);
  const aliases = new Set(needed.keys());
  addActiveFlowRetryAliases(aliases, configs, taskFlows);
  addAliasLadderRetryAliases(aliases, configs);
  return aliases;
}

/** Statically enumerates an alias's leg harnesses without touching a harness. */
export function aliasStaticLegs(
  aliases: Record<string, AliasConfig>,
  name: string,
): AliasStaticLegs {
  const harnesses: string[] = [];
  const deadReasons: string[] = [];
  const walk = (aliasName: string, path: readonly string[]): void => {
    const alias = aliases[aliasName];
    if (!alias) return;
    harnesses.push(alias.harness);
    for (const fallback of alias.fallbacks ?? []) {
      if ("alias" in fallback) {
        const target = fallback.alias;
        if (!aliases[target]) {
          deadReasons.push(
            `fallback alias "${target}" names no run-config alias`,
          );
          continue;
        }
        const at = path.indexOf(target);
        if (at !== -1) {
          deadReasons.push(
            `fallback alias chain forms a cycle: ${[
              ...path.slice(at),
              target,
            ].join(" -> ")}`,
          );
          continue;
        }
        walk(target, [...path, target]);
      } else {
        harnesses.push(fallback.harness ?? alias.harness);
      }
    }
  };
  if (aliases[name]) walk(name, [name]);
  return { harnesses: [...new Set(harnesses)], deadReasons };
}

/** The finding message for a harness no launch registered. */
export function registeredMessage(
  harness: string,
  registered: ReadonlySet<string>,
): string {
  return `harness "${harness}" is not registered (registered: ${[...registered].join(", ") || "none"})`;
}

/**
 * Needed aliases with no leg that could run even before any probe: every leg's
 * harness is unregistered or its executable is unavailable, or its fallback
 * references are broken. One blocking finding names the role and the reasons.
 */
export function staticRoleFindings(args: {
  configs: ConfigBundle;
  effective: EffectiveFlow;
  registered: ReadonlySet<string>;
  unavailable: ReadonlySet<string>;
  file: string;
}): StaticRoleResult {
  const { configs, effective, registered, unavailable, file } = args;
  const findings: Finding[] = [];
  const blockedHarnesses = new Set<string>();
  const staticDead = new Set<string>();
  for (const [name, ref] of effective.needed) {
    const alias = configs.run.aliases[name];
    if (!alias) continue;
    const legs = aliasStaticLegs(configs.run.aliases, name);
    const usable = legs.harnesses.some(
      (harness) => registered.has(harness) && !unavailable.has(harness),
    );
    if (usable) continue;
    staticDead.add(name);
    const reasons: string[] = [];
    for (const harness of legs.harnesses) {
      if (!registered.has(harness)) {
        reasons.push(registeredMessage(harness, registered));
      } else if (unavailable.has(harness)) {
        reasons.push(
          `harness "${harness}" binary is not executable or not on PATH`,
        );
        blockedHarnesses.add(harness);
      }
    }
    reasons.push(...legs.deadReasons);
    findings.push({
      file,
      key: `aliases.${name}`,
      scope: "blocking",
      message: `role "${name}" has no usable leg (${ref}): ${[...new Set(reasons)].join("; ") || "no configured leg"}`,
    });
  }
  return { findings, blockedHarnesses, staticDead };
}

/**
 * Binary and LSP findings warn unless the missing executable is the reason a
 * needed role has no usable leg; those findings stay blocking with the role.
 */
export function classifyBinaryFindings(
  findings: readonly Finding[],
  binaries: Record<string, string | undefined> | undefined,
  blockedHarnesses: ReadonlySet<string>,
): void {
  for (const finding of findings) {
    const harness =
      binaries === undefined
        ? undefined
        : Object.keys(binaries).find(
            (id) =>
              finding.key === `harnesses.${id}.binary` ||
              finding.key === `harnesses.${id}.acpx.agent`,
          );
    if (harness !== undefined && blockedHarnesses.has(harness)) {
      finding.scope = "blocking";
      continue;
    }
    if (
      finding.key === "lsp" ||
      (finding.key.startsWith("harnesses.") && harness !== undefined)
    )
      finding.scope = "warning";
  }
}
