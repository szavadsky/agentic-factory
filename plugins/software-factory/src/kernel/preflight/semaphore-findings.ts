/** Pre-flight validation for semaphore declarations, references and backpressure rules. */

import {
  findBackpressureCycle,
  findTurnToGateBackpressurePath,
} from "../../core/semaphore-backpressure.js";
import type { SemaphoreDeclaration } from "../../core/semaphores-types.js";
import type { Finding } from "../findings.js";
import {
  mergeSemaphoreDeclarations,
  scriptSemaphoreName,
  tierSemaphoreCandidates,
} from "../semaphores.js";
import type { ConfigBundle } from "../types.js";
import type { configFilePaths } from "../config.js";

/** Every semaphore name a config layer references, with the file and key to blame. */
function semaphoreReferences(
  configs: ConfigBundle,
  files: ReturnType<typeof configFilePaths>,
  processFile: string,
): { name: string; file: string; key: string }[] {
  const references: { name: string; file: string; key: string }[] = [];
  for (const [key, name] of [
    ["limits.overallSemaphore", configs.run.limits.overallSemaphore],
    ["limits.scriptSemaphore", configs.run.limits.scriptSemaphore],
  ] as const) {
    if (name !== undefined) references.push({ name, file: files.run, key });
  }
  for (const [id, entry] of Object.entries(configs.run.harnesses ?? {})) {
    if (entry.semaphore !== undefined) {
      references.push({
        name: entry.semaphore,
        file: files.run,
        key: `harnesses.${id}.semaphore`,
      });
    }
  }
  for (const gate of configs.repo.gates) {
    for (const name of gate.semaphores ?? []) {
      references.push({
        name,
        file: files.repo,
        key: `gates.${gate.id}.semaphores`,
      });
    }
  }
  for (const [flow, definition] of Object.entries(configs.process.flows)) {
    for (const step of definition.steps) {
      for (const name of step.semaphores ?? []) {
        references.push({
          name,
          file: processFile,
          key: `flows.${flow}.steps.${step.id}.semaphores`,
        });
      }
    }
  }
  return references;
}

/** Semaphore names held by declared gates. */
function gateSemaphoreNames(configs: ConfigBundle): Set<string> {
  const names = new Set<string>();
  for (const gate of configs.repo.gates) {
    for (const name of gate.semaphores ?? []) names.add(name);
  }
  return names;
}

/** Semaphore names held by agent turns (overall, step, harness, subscription, script). */
function turnSemaphoreNameSet(configs: ConfigBundle): Set<string> {
  const names = new Set<string>(tierSemaphoreCandidates(configs));
  if (configs.run.limits.overallSemaphore !== undefined) {
    names.add(configs.run.limits.overallSemaphore);
  }
  names.add(scriptSemaphoreName(configs));
  for (const definition of Object.values(configs.process.flows)) {
    for (const step of definition.steps) {
      for (const name of step.semaphores ?? []) names.add(name);
    }
  }
  return names;
}

/** Maps a semaphore name to the first layer file declaring backpressure on it. */
function backpressureOwnerFile(
  name: string,
  configs: ConfigBundle,
  files: ReturnType<typeof configFilePaths>,
  processFile: string,
): string {
  const layers: [string, ConfigBundle["repo"]["semaphores"]][] = [
    [files.repo, configs.repo.semaphores],
    [processFile, configs.process.semaphores],
    [files.run, configs.run.semaphores],
  ];
  for (const [file, list] of layers) {
    if (
      list?.some(
        (decl) => decl.name === name && (decl.backpressure?.length ?? 0) > 0,
      )
    ) {
      return file;
    }
  }
  return files.run;
}

function semaphoreConflictFile(
  layer: string,
  files: ReturnType<typeof configFilePaths>,
  processFile: string,
): string {
  if (layer === "repo") return files.repo;
  if (layer === "process") return processFile;
  return files.run;
}

function conflictFindings(
  conflicts: ReturnType<typeof mergeSemaphoreDeclarations>["conflicts"],
  files: ReturnType<typeof configFilePaths>,
  processFile: string,
): Finding[] {
  const findings: Finding[] = [];
  for (const conflict of conflicts) {
    const file = semaphoreConflictFile(conflict.layer, files, processFile);
    const suffix =
      conflict.field === "backpressure" || conflict.field === "tier"
        ? `.${conflict.field}`
        : "";
    const key = `semaphores.${conflict.name}${suffix}`;
    if (conflict.message !== undefined) {
      findings.push({
        file,
        key,
        message: conflict.message,
      });
    } else {
      findings.push({
        file,
        key,
        message: `max ${conflict.max} conflicts with max ${conflict.previousMax} declared in another layer`,
      });
    }
  }
  return findings;
}

function referenceFindings(
  configs: ConfigBundle,
  files: ReturnType<typeof configFilePaths>,
  processFile: string,
  declared: Set<string>,
): Finding[] {
  const findings: Finding[] = [];
  for (const { name, file, key } of semaphoreReferences(
    configs,
    files,
    processFile,
  )) {
    if (declared.has(name)) continue;
    findings.push({
      file,
      key,
      message: `no semaphore named "${name}" is declared in any layer`,
    });
  }
  return findings;
}

function backpressureTargetFindings(
  configs: ConfigBundle,
  files: ReturnType<typeof configFilePaths>,
  processFile: string,
  declared: Set<string>,
): Finding[] {
  const findings: Finding[] = [];
  for (const [file, list] of [
    [files.repo, configs.repo.semaphores],
    [processFile, configs.process.semaphores],
    [files.run, configs.run.semaphores],
  ] as const) {
    for (const declaration of list ?? []) {
      for (const rule of declaration.backpressure ?? []) {
        if (declared.has(rule.target)) continue;
        findings.push({
          file,
          key: `semaphores.${declaration.name}.backpressure`,
          message: `no semaphore named "${rule.target}" is declared in any layer`,
        });
      }
    }
  }
  return findings;
}

function backpressureGraphFindings(
  declarations: SemaphoreDeclaration[],
  configs: ConfigBundle,
  files: ReturnType<typeof configFilePaths>,
  processFile: string,
): Finding[] {
  const findings: Finding[] = [];
  const cycle = findBackpressureCycle(declarations);
  if (cycle !== undefined) {
    findings.push({
      file: backpressureOwnerFile(cycle[0]!, configs, files, processFile),
      key: `semaphores.${cycle[0]}.backpressure`,
      message: `backpressure cycle detected: ${cycle.join(" -> ")}`,
    });
  }
  const inverted = findTurnToGateBackpressurePath(
    declarations,
    turnSemaphoreNameSet(configs),
    gateSemaphoreNames(configs),
  );
  if (inverted !== undefined) {
    findings.push({
      file: backpressureOwnerFile(inverted[0]!, configs, files, processFile),
      key: `semaphores.${inverted[0]}.backpressure`,
      message: `backpressure path ${inverted.join(" -> ")} lets a gate wait for turn capacity; a turn may wait for gate capacity, never the reverse`,
    });
  }
  return findings;
}

/**
 * Semaphore declarations are global: a name used in two layers is one
 * semaphore, so a differing max or conflicting backpressure rule is refused
 * instead of letting one layer win. Every reference and backpressure target
 * must name a declaration from some layer or a named subscription (implicit
 * max 1). Backpressure graphs must be acyclic and must never let a gate wait
 * for turn capacity.
 */
export function semaphoreFindings(
  configs: ConfigBundle,
  files: ReturnType<typeof configFilePaths>,
  processFile: string,
): Finding[] {
  const { declarations, conflicts } = mergeSemaphoreDeclarations(configs);
  const declared = new Set(declarations.map((declaration) => declaration.name));
  return [
    ...conflictFindings(conflicts, files, processFile),
    ...referenceFindings(configs, files, processFile, declared),
    ...backpressureTargetFindings(configs, files, processFile, declared),
    ...backpressureGraphFindings(declarations, configs, files, processFile),
  ];
}
