/** Config checks: acpx options, binaries, aliases, task flows and tiers. */

import path from "node:path";
import { resolveAcpxCommand } from "../../harness/acpx/command.js";
import { acpxOptionProblems } from "../../harness/acpx/options.js";
import {
  YAML_LSP_COMMAND,
  YAML_LSP_BINARY,
  yamlLspLauncher,
} from "../artifact-lsp.js";
import { resolveBaseCommit } from "../goal-base.js";
import { terminalFactFromRecords } from "../derive-task-facts.js";
import { TERMINAL } from "../worktree/reclaim-state.js";
import { processFilePath, type configFilePaths } from "../config.js";
import type { Finding } from "../findings.js";
import { outcomeSchemaFor, outcomeSchemaNames } from "../outcome-schemas.js";
import { resourceMinimumFindings } from "./resource-findings.js";
import { semaphoreFindings } from "./semaphore-findings.js";
import type {
  AliasConfig,
  ArtifactStore,
  ConfigBundle,
  GoalPaths,
  GoalRoots,
  HarnessConfig,
  ProcessConfig,
  SlowFastMode,
} from "../types.js";
import {
  escalationFindings,
  fallbackAliasFindings,
  flowStepSchemaFindings,
  isExecutable,
  sameRepoMultiRepoFindings,
  subscriptionPoolFindings,
  trivialFollowUpFindings,
} from "./checks.js";
import { aliasStaticLegs, effectiveFlow } from "./effective.js";
import { requiredAliases, roleAliasFindings } from "./required-aliases.js";
import { writableRoot } from "./writable.js";

/** Harnesses reachable through the aliases needed by the active flow. */
function neededHarnessIds(
  aliases: Record<string, AliasConfig>,
  needed: ReadonlySet<string>,
): Set<string> {
  const harnesses = new Set<string>();
  for (const alias of needed) {
    if (!aliases[alias]) continue;
    for (const harness of aliasStaticLegs(aliases, alias).harnesses) {
      harnesses.add(harness);
    }
  }
  return harnesses;
}

/**
 * The acpx adapter reads `options.args`, `options.env` and `options.envAppend`.
 * Unknown keys and problems on entries no needed alias uses are warnings; a
 * malformed shape on an entry a needed alias uses refuses the launch by its
 * config path, before an adapter is constructed or a child is spawned.
 */
export function acpxOptionFindings(
  harnesses: Record<string, HarnessConfig> | undefined,
  aliases: Record<string, AliasConfig>,
  needed: ReadonlySet<string>,
  file: string,
): Finding[] {
  const neededHarnesses = neededHarnessIds(aliases, needed);
  const findings: Finding[] = [];
  for (const [id, entry] of Object.entries(harnesses ?? {})) {
    if (!entry.acpx) continue;
    for (const problem of acpxOptionProblems(entry.options)) {
      const blocking = problem.kind === "shape" && neededHarnesses.has(id);
      findings.push({
        file,
        key: `harnesses.${id}.options.${problem.key}`,
        message: problem.message,
        ...(blocking ? {} : { scope: "warning" as const }),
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

function rootFinding(
  findings: Finding[],
  file: string,
  key: string,
  dir: string,
  repoRoot: string,
  problem?: string,
  scope?: "warning",
): void {
  if (inside(dir, repoRoot)) {
    findings.push({
      file,
      key,
      message: `${key} "${dir}" must be outside the repository (${repoRoot})`,
      ...(scope ? { scope } : {}),
    });
  } else if (problem) {
    findings.push({
      file,
      key,
      message: `${key} "${dir}" is not writable: ${problem}`,
      ...(scope ? { scope } : {}),
    });
  }
}

/** Aliases the process config names but the run config lacks; only active-mode needs block. */
function requiredAliasFindings(
  process: ProcessConfig,
  aliases: Record<string, AliasConfig>,
  file: string,
  needed: ReadonlySet<string>,
): Finding[] {
  const findings: Finding[] = [];
  for (const [alias, ref] of requiredAliases(process, aliases)) {
    if (!aliases[alias]) {
      findings.push({
        file,
        key: `aliases.${alias}`,
        message: `required by ${ref} but missing`,
        ...(needed.has(alias) ? {} : { scope: "warning" as const }),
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

/** Flows named by live task files (no merged, finished or cancelled terminal fact). */
export async function liveTaskFlows(
  store: ArtifactStore,
): Promise<Set<string>> {
  const tasks = await store.listTasks();
  if (tasks.length === 0) return new Set();
  const records = await store.listRecords();
  const flows = new Set<string>();
  for (const task of tasks) {
    const fact = terminalFactFromRecords(records, task.slug, task.kind);
    if (fact && TERMINAL.has(fact.status)) continue;
    flows.add(task.flow);
  }
  return flows;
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

/** Whether a harness entry declares a config file that takes the artifact servers. */
function installsLsp(entry: HarnessConfig | undefined): boolean {
  return Object.values(entry?.config ?? {}).some((file) => file.lsp);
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
  // The artifact servers run under Bun, so a harness that installs them needs it. Only a call that names executables checks them.
  if (
    configs.run.lsp &&
    Object.keys(binaries).some((id) =>
      installsLsp(configs.run.harnesses?.[id]),
    ) &&
    !isExecutable(yamlLspLauncher())
  ) {
    findings.push({
      file: files.run,
      key: "lsp",
      message: `lsp is enabled but "${YAML_LSP_COMMAND}" is not on PATH: a harness needs Bun to run the portable "${YAML_LSP_BINARY}" server`,
    });
  }
  return { findings, unavailable };
}

/**
 * Writable-root checks: worktreeRoot blocks pre-flight, while sessions.dir and
 * records.dir warn (a misconfigured dir fails only when those paths are used).
 */
export async function rootFindings(
  roots: GoalRoots,
  files: ReturnType<typeof configFilePaths>,
): Promise<Finding[]> {
  const findings: Finding[] = [];
  const worktreeProblem = inside(roots.worktreeRoot, roots.repoRoot)
    ? undefined
    : await writableRoot(roots.worktreeRoot);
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
    : await writableRoot(roots.sessionsDir);
  rootFinding(
    findings,
    files.run,
    "sessions.dir",
    roots.sessionsDir,
    roots.repoRoot,
    sessionsProblem,
    "warning",
  );
  const recordsProblem = inside(roots.recordsRoot, roots.repoRoot)
    ? undefined
    : await writableRoot(roots.recordsRoot);
  rootFinding(
    findings,
    files.run,
    "records.dir",
    roots.recordsRoot,
    roots.repoRoot,
    recordsProblem,
    "warning",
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

/** Task files whose type the config does not define (a task-level warning). */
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
      scope: "warning" as const,
    }));
}

/**
 * The static config findings: aliases, fallbacks, pools, process types, tiers,
 * semaphores. Slow/fast mode decides which references block pre-flight and
 * which are warnings.
 */
export async function configFindings(
  configs: ConfigBundle,
  files: ReturnType<typeof configFilePaths>,
  store?: ArtifactStore,
  options: {
    slowFastMode?: SlowFastMode;
    taskFlows?: ReadonlySet<string>;
  } = {},
): Promise<Finding[]> {
  const findings: Finding[] = [];
  const effective = effectiveFlow(
    configs,
    options.slowFastMode,
    options.taskFlows,
  );
  const warning = (items: Finding[]): Finding[] =>
    items.map((finding) => ({ ...finding, scope: "warning" as const }));
  findings.push(...warning(sameRepoMultiRepoFindings(configs, files.repo)));
  findings.push(
    ...requiredAliasFindings(
      configs.process,
      configs.run.aliases,
      files.run,
      new Set(effective.needed.keys()),
    ),
  );
  findings.push(
    ...roleAliasFindings(
      configs.process,
      configs.run.aliases,
      files.run,
      effective.activeRefs,
    ),
  );
  findings.push(...warning(escalationFindings(configs.run.aliases, files.run)));
  findings.push(
    ...warning(fallbackAliasFindings(configs.run.aliases, files.run)),
  );
  findings.push(
    ...warning(subscriptionPoolFindings(configs.run.aliases, files.run)),
  );
  findings.push(
    ...acpxOptionFindings(
      configs.run.harnesses,
      configs.run.aliases,
      new Set(effective.needed.keys()),
      files.run,
    ),
  );
  findings.push(...(await resourceMinimumFindings(configs, files.repo)));

  // A task type owns its flow and output schema. A type naming either one
  // wrongly would quarantine every task of that type or fail mid-turn, after
  // the plan spent, so pre-flight warns instead of refusing the config.
  const processFile = processFilePath(files);
  findings.push(...warning(semaphoreFindings(configs, files, processFile)));
  findings.push(...warning(taskTypeFindings(configs.process, processFile)));
  findings.push(
    ...warning(flowStepSchemaFindings(configs.process, processFile)),
  );
  // A trivial task implements in the front's session, so a follow-up declared
  // on a step of that flow would never run: warn instead of letting the
  // config claim a mode the turn ignores.
  findings.push(
    ...warning(trivialFollowUpFindings(configs.process, processFile)),
  );
  // An escalated task naming a missing alias would fail only mid-turn, after
  // the plan spent, so it is a warning too.
  if (store) {
    findings.push(...warning(await tierFindings(store, configs.run.aliases)));
  }
  return findings;
}
