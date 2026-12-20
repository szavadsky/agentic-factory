/** Config checks: acpx options, binaries, aliases and tiers. */

import fs from "node:fs";
import path from "node:path";
import { resolveAcpxCommand } from "../../harness/acpx/command.js";
import { acpxOptionProblems } from "../../harness/acpx/options.js";
import { OMP_ID } from "../../harness/omp/types.js";
import {
  YAML_LSP_COMMAND,
  YAML_LSP_BINARY,
  yamlLspLauncher,
} from "../artifact-lsp.js";
import { resolveBaseCommit } from "../baseline-recheck.js";
import { processFilePath, type configFilePaths } from "../config.js";
import type { Finding } from "../findings.js";
import { outcomeSchemaFor, outcomeSchemaNames } from "../outcome-schemas.js";
import { mergeSemaphoreDeclarations } from "../semaphores.js";
import type {
  AliasConfig,
  ArtifactStore,
  ConfigBundle,
  GoalPaths,
  GoalRoots,
  HarnessConfig,
  ProcessConfig,
} from "../types.js";
import {
  escalationFindings,
  fallbackAliasFindings,
  isExecutable,
  sameRepoMultiRepoFindings,
  scoutsConsumerFindings,
  subscriptionPoolFindings,
  trivialFollowUpFindings,
} from "./checks.js";
import { requiredAliases, roleAliasFindings } from "./required-aliases.js";

/**
 * The acpx adapter reads `options.args` and `options.env`; every other option
 * key is opaque. The shapes are checked here so a launch refuses a malformed
 * value with the config key, before an adapter is constructed or a child is
 * spawned.
 */
export function acpxOptionFindings(
  harnesses: Record<string, HarnessConfig> | undefined,
  file: string,
): Finding[] {
  const findings: Finding[] = [];
  for (const [id, entry] of Object.entries(harnesses ?? {})) {
    if (!entry.acpx) continue;
    for (const problem of acpxOptionProblems(entry.options)) {
      findings.push({
        file,
        key: `harnesses.${id}.options.${problem.key}`,
        message: problem.message,
      });
    }
  }
  return findings;
}

function inside(child: string, parent: string): boolean {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/**
 * resolveAcpxCommand's last-resort executable when acpx is not on PATH
 * (`src/harness/acpx/command.ts`): either the literal `bunx` or the absolute
 * bunx path it resolves. Pre-flight receives only the binary, so this basename
 * identifies the on-demand route.
 */
const ACPX_ON_DEMAND_BINARY = "bunx";

/**
 * One harness executable that pre-flight must find; the key is the run-config
 * path the operator sets to point at it.
 */
function binaryFinding(
  findings: Finding[],
  file: string,
  harness: string,
  binary: string | undefined,
  key: string,
  unavailable: Set<string>,
): void {
  if (isExecutable(binary)) return;
  unavailable.add(harness);
  // resolveAcpxCommand reports `bunx` when acpx is absent; naming only the
  // shim would hide the dispatcher and the route the operator must provide.
  const message =
    binary !== undefined && path.basename(binary) === ACPX_ON_DEMAND_BINARY
      ? `acpx is not on PATH and the on-demand \`bunx acpx\` route cannot run: binary "bunx" is not executable or not on PATH`
      : `binary "${binary ?? harness}" is not executable or not on PATH`;
  findings.push({ file, key, message });
}

async function writable(dir: string): Promise<string | undefined> {
  try {
    await fs.promises.mkdir(dir, { recursive: true });
    const probe = await fs.promises.mkdtemp(path.join(dir, ".preflight-"));
    await fs.promises.rm(probe, { recursive: true, force: true });
    return undefined;
  } catch (err) {
    return (err as Error).message;
  }
}

function rootFinding(
  findings: Finding[],
  file: string,
  key: string,
  dir: string,
  repoRoot: string,
  problem?: string,
): void {
  if (inside(dir, repoRoot)) {
    findings.push({
      file,
      key,
      message: `${key} "${dir}" must be outside the repository (${repoRoot})`,
    });
  } else if (problem) {
    findings.push({
      file,
      key,
      message: `${key} "${dir}" is not writable: ${problem}`,
    });
  }
}

/** Aliases the process config names but the run config lacks. */
function requiredAliasFindings(
  process: ProcessConfig,
  aliases: Record<string, AliasConfig>,
  file: string,
): Finding[] {
  const findings: Finding[] = [];
  for (const [alias, ref] of requiredAliases(process, aliases)) {
    if (!aliases[alias]) {
      findings.push({
        file,
        key: `aliases.${alias}`,
        message: `required by ${ref} but missing`,
      });
    }
  }
  return findings;
}

/** Task types must name a configured flow and a kernel outcome schema. */
function taskTypeFindings(
  process: ProcessConfig,
  processFile: string,
): Finding[] {
  const findings: Finding[] = [];
  for (const [name, definition] of Object.entries(process.taskTypes)) {
    if (!Object.hasOwn(process.flows, definition.flow)) {
      findings.push({
        file: processFile,
        key: `taskTypes.${name}.flow`,
        message: `flow "${definition.flow}" is not configured`,
      });
    }
    if (!outcomeSchemaFor(definition.schema)) {
      findings.push({
        file: processFile,
        key: `taskTypes.${name}.schema`,
        message: `schema "${definition.schema}" is not a kernel outcome schema (${outcomeSchemaNames()})`,
      });
    }
  }
  return findings;
}

/** Flow steps declaring `schema` must name a kernel outcome schema. */
function flowStepSchemaFindings(
  process: ProcessConfig,
  processFile: string,
): Finding[] {
  const findings: Finding[] = [];
  for (const [flowName, flow] of Object.entries(process.flows)) {
    for (const step of flow.steps) {
      if (step.schema === undefined || outcomeSchemaFor(step.schema)) continue;
      findings.push({
        file: processFile,
        key: `flows.${flowName}.steps.${step.id}.schema`,
        message: `schema "${step.schema}" is not a kernel outcome schema (${outcomeSchemaNames()})`,
      });
    }
  }
  return findings;
}

/** A task tier names a run-config alias directly. */
async function tierFindings(
  store: ArtifactStore,
  aliases: Record<string, AliasConfig>,
): Promise<Finding[]> {
  const findings: Finding[] = [];
  for (const task of await store.listTasks()) {
    if (!task.tier || task.tier === "default" || aliases[task.tier]) continue;
    findings.push({
      file: store.tasks.path(task.slug),
      key: "tier",
      message: `tier "${task.tier}" names no run-config alias`,
    });
  }
  return findings;
}

/** Every harness some configured alias or fallback can run. */
export function usedHarnesses(
  aliases: Record<string, AliasConfig>,
): Set<string> {
  const used = new Set<string>();
  for (const alias of Object.values(aliases)) {
    used.add(alias.harness);
    for (const fallback of alias.fallbacks ?? []) {
      if ("model" in fallback && fallback.harness) used.add(fallback.harness);
    }
  }
  return used;
}

/** Real-launch executable checks, and the harnesses that could not run. */
export function harnessBinaries(
  configs: ConfigBundle,
  files: ReturnType<typeof configFilePaths>,
  binaries: Record<string, string | undefined>,
): { findings: Finding[]; unavailable: Set<string> } {
  const findings: Finding[] = [];
  const unavailable = new Set<string>();
  for (const harness of Object.keys(binaries).sort()) {
    const entry = configs.run.harnesses?.[harness];
    if (entry?.acpx?.raw) {
      // A raw agent is still spawned by acpx, so both executables must run:
      // the dispatcher (config override, else PATH/bunx) and the agent head.
      binaryFinding(
        findings,
        files.run,
        harness,
        resolveAcpxCommand(entry.binary).binary,
        `harnesses.${harness}.binary`,
        unavailable,
      );
      binaryFinding(
        findings,
        files.run,
        harness,
        binaries[harness],
        `harnesses.${harness}.acpx.agent`,
        unavailable,
      );
      continue;
    }
    binaryFinding(
      findings,
      files.run,
      harness,
      binaries[harness],
      `harnesses.${harness}.binary`,
      unavailable,
    );
  }
  // omp's built-in yamlls entry needs the server binary; it does not ship one.
  // Only a call that names executables checks them (`binaries` omitted means an
  // injected harness and no executable surface).
  if (
    configs.run.lsp &&
    Object.hasOwn(binaries, OMP_ID) &&
    !isExecutable(yamlLspLauncher())
  ) {
    findings.push({
      file: files.run,
      key: "lsp",
      message: `lsp is enabled but "${YAML_LSP_COMMAND}" is not on PATH: omp needs Bun to run the portable "${YAML_LSP_BINARY}" server`,
    });
  }
  return { findings, unavailable };
}

/** Writable-root checks for the scratch worktree root, the sessions dir and the records root. */
export async function rootFindings(
  roots: GoalRoots,
  files: ReturnType<typeof configFilePaths>,
): Promise<Finding[]> {
  const findings: Finding[] = [];
  const worktreeProblem = inside(roots.worktreeRoot, roots.repoRoot)
    ? undefined
    : await writable(roots.worktreeRoot);
  rootFinding(
    findings,
    files.run,
    "worktreeRoot",
    roots.worktreeRoot,
    roots.repoRoot,
    worktreeProblem,
  );
  const sessionsProblem = inside(roots.sessionsDir, roots.repoRoot)
    ? undefined
    : await writable(roots.sessionsDir);
  rootFinding(
    findings,
    files.run,
    "sessions.dir",
    roots.sessionsDir,
    roots.repoRoot,
    sessionsProblem,
  );
  const recordsProblem = inside(roots.recordsRoot, roots.repoRoot)
    ? undefined
    : await writable(roots.recordsRoot);
  rootFinding(
    findings,
    files.run,
    "records.dir",
    roots.recordsRoot,
    roots.repoRoot,
    recordsProblem,
  );
  return findings;
}

export async function baseBranchFindings(
  paths: GoalPaths,
  configs: ConfigBundle,
  files: ReturnType<typeof configFilePaths>,
  scoped = false,
): Promise<{ findings: Finding[]; baseCommit?: string }> {
  const baseCommit = await resolveBaseCommit(
    paths.repoRoot,
    configs.repo.baseBranch,
  );
  if (baseCommit) return { findings: [], baseCommit };
  return {
    findings: [
      {
        file: files.repo,
        key: "baseBranch",
        message: `branch "${configs.repo.baseBranch}" does not exist${scoped ? ` in ${paths.repoRoot}` : ""}`,
      },
    ],
  };
}

export function uniqueFindings(findings: Finding[]): Finding[] {
  const unique = new Map<string, Finding>();
  for (const finding of findings) {
    unique.set(
      `${finding.file}\u0000${finding.key}\u0000${finding.message}`,
      finding,
    );
  }
  return [...unique.values()];
}

/** Task files whose type the config does not define. */
export async function unconfiguredTaskFindings(
  store: ArtifactStore,
): Promise<Finding[]> {
  const taskFindings = await store.scanTaskFindings();
  return taskFindings
    .filter((finding) => finding.kind === "unconfigured-type")
    .map((finding) => ({
      file: finding.file,
      key: "task",
      message: `${finding.kind}: ${finding.reason}`,
    }));
}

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

/**
 * Semaphore declarations are global: a name used in two layers is one
 * semaphore, so a differing max is refused instead of letting one layer win.
 * Every reference must name a declaration from some layer or a named
 * subscription (implicit max 1), so a typo in a gate, harness, step or the
 * overall limit fails before a turn or gate runs.
 */
function semaphoreFindings(
  configs: ConfigBundle,
  files: ReturnType<typeof configFilePaths>,
  processFile: string,
): Finding[] {
  const findings: Finding[] = [];
  const { declarations, conflicts } = mergeSemaphoreDeclarations(configs);
  for (const conflict of conflicts) {
    const file =
      conflict.layer === "repo"
        ? files.repo
        : conflict.layer === "process"
          ? processFile
          : files.run;
    findings.push({
      file,
      key: `semaphores.${conflict.name}`,
      message: `max ${conflict.max} conflicts with max ${conflict.previousMax} declared in another layer`,
    });
  }
  const declared = new Set(declarations.map((declaration) => declaration.name));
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

/** The static config findings: aliases, fallbacks, pools, process types, tiers, semaphores. */
export async function configFindings(
  configs: ConfigBundle,
  files: ReturnType<typeof configFilePaths>,
  store?: ArtifactStore,
): Promise<Finding[]> {
  const findings: Finding[] = [];
  findings.push(...sameRepoMultiRepoFindings(configs, files.repo));
  findings.push(
    ...requiredAliasFindings(configs.process, configs.run.aliases, files.run),
  );
  findings.push(
    ...roleAliasFindings(configs.process, configs.run.aliases, files.run),
  );
  findings.push(...escalationFindings(configs.run.aliases, files.run));
  findings.push(...fallbackAliasFindings(configs.run.aliases, files.run));
  findings.push(...subscriptionPoolFindings(configs.run.aliases, files.run));
  findings.push(...scoutsConsumerFindings(configs, files.run));
  findings.push(...acpxOptionFindings(configs.run.harnesses, files.run));

  // A task type owns its flow and output schema. A type naming either one
  // wrongly would quarantine every task of that type or fail mid-turn, after
  // the plan spent, so pre-flight refuses the config instead.
  const processFile = processFilePath(files);
  findings.push(...semaphoreFindings(configs, files, processFile));
  findings.push(...taskTypeFindings(configs.process, processFile));
  findings.push(...flowStepSchemaFindings(configs.process, processFile));
  // A trivial task implements in the front's session, so a follow-up declared
  // on a step of that flow would never run: refuse it instead of letting the
  // config claim a mode the turn ignores.
  findings.push(...trivialFollowUpFindings(configs.process, processFile));
  // An escalated task naming a missing alias would fail only mid-turn, after
  // the plan spent.
  if (store) {
    findings.push(...(await tierFindings(store, configs.run.aliases)));
  }
  return findings;
}
