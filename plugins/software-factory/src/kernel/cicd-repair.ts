/**
 * The kernel-authored CI/CD repair task. Repairs are keyed by failure: one
 * repair per gate-ledger failure (a gate plus its test or fingerprint), never
 * per report record. A repeat of the same failure reuses its repair and
 * appends evidence to an open brief; a different failure opens its own repair
 * and keeps its own skips. The one constructor serves the skip-and-repair path
 * and the cannot-close path.
 */
import fs from "node:fs";
import path from "node:path";
import {
  readRepairIndex,
  withRepairIndexLock,
  writeRepairIndex,
} from "./cicd-repair-index.js";
import {
  addSkip,
  clearSkipsOf,
  readSkips,
  skipListPath,
  transferSkipsOwner,
} from "./cicd-skip.js";
import {
  CICD_ARCHITECT_OWNER,
  CICD_REPAIR_TYPE,
  type CicdRepairEvidence,
  type CicdRepairFailure,
  type CicdRepairIndex,
  type CicdRepairIndexEntry,
  type CicdSkipEntry,
  type OpenCicdRepairRequest,
} from "./cicd-repair-types.js";
import { packageRoot } from "./config.js";
import {
  devCicdConcernFingerprint,
  devCicdFileFingerprint,
  resolveDevCicdGateName,
} from "./gate-identity-ledger-identities.js";
import { KERNEL_TASK_WRITER } from "./task-writer.js";
import type { derive } from "./derive.js";
import { deriveForRuntime } from "./runtime-derive.js";
import type {
  ArtifactStore,
  KernelRuntime,
  OpenDevCicdConcern,
  State,
  TaskFile,
  TaskStatus,
} from "./types.js";

const CLOSED: ReadonlySet<TaskStatus | undefined> = new Set<TaskStatus>([
  "merged",
  "finished",
  "parked",
  "cancelled",
]);

/** Closed without merging: the repair failed and its skips are orphaned. */
const FAILED: ReadonlySet<TaskStatus | undefined> = new Set<TaskStatus>([
  "finished",
  "parked",
  "cancelled",
]);

const TEMPLATE = path.join(packageRoot, "config", "cicd-repair-task.md");

function evidenceBlock(
  runtime: KernelRuntime,
  evidence: CicdRepairEvidence,
): string {
  const lines: string[] = [];
  const indent = (value: string): string => value.replace(/\r?\n/g, "\n  ");
  if (runtime.store.recordsDir) {
    lines.push(`- records root: \`${runtime.store.recordsDir}\``);
  }
  if (evidence.concern) {
    lines.push(`- concern evidence: ${indent(evidence.concern)}`);
  }
  if (evidence.pipeline) {
    lines.push(`- dev-pipeline verdict: ${indent(evidence.pipeline)}`);
  }
  if (evidence.pipelineRecord) {
    lines.push(`- dev-pipeline record: \`${evidence.pipelineRecord}\``);
  }
  if (evidence.pipelineLog) {
    lines.push(`- dev-pipeline log: \`${evidence.pipelineLog}\``);
  }
  for (const adjudication of evidence.adjudications ?? []) {
    lines.push(`- confirmed adjudication: ${indent(adjudication)}`);
  }
  if (evidence.adjudicationRecord) {
    lines.push(`- adjudicating record: \`${evidence.adjudicationRecord}\``);
  }
  return lines.length > 0 ? lines.join("\n") : "- (no extra evidence recorded)";
}

function renderBody(
  runtime: KernelRuntime,
  tests: readonly string[],
  cause: string,
  evidence: CicdRepairEvidence = {},
): string {
  return fs
    .readFileSync(TEMPLATE, "utf8")
    .replace(
      "{{tests}}",
      tests.length > 0
        ? tests.map((test) => `- \`${test}\``).join("\n")
        : "- (no tests were skipped for this repair)",
    )
    .replace("{{cause}}", cause)
    .replace("{{evidence}}", evidenceBlock(runtime, evidence))
    .replace("{{skip_path}}", skipListPath(runtime.store.goalDir));
}

function failureKeys(failures: readonly CicdRepairFailure[]): string[] {
  const keys = new Set<string>();
  for (const failure of failures) {
    const repoPrefix = `${failure.repo ? `${failure.repo}\u0000` : ""}`;
    if (failure.test !== undefined && failure.test.length > 0) {
      keys.add(`${repoPrefix}${failure.gate}\u0000test\u0000${failure.test}`);
    }
    if (failure.fingerprint !== undefined && failure.fingerprint.length > 0) {
      keys.add(
        `${repoPrefix}${failure.gate}\u0000fingerprint\u0000${failure.fingerprint}`,
      );
    }
  }
  return [...keys];
}

function gateForRequest(
  runtime: KernelRuntime,
  request: OpenCicdRepairRequest,
): string {
  const concern = request.evidence?.concern;
  return resolveDevCicdGateName(runtime.configs.repo.gates, {
    summary: request.cause,
    ...(concern ? { evidence: concern } : {}),
  });
}

function fallbackFailures(
  runtime: KernelRuntime,
  request: OpenCicdRepairRequest,
  tests: readonly string[],
): CicdRepairFailure[] {
  const gate = gateForRequest(runtime, request);
  if (tests.length > 0) {
    return tests.map((test) => ({
      gate,
      test,
      fingerprint: devCicdFileFingerprint(gate, request.kind, test),
    }));
  }
  const concern = request.evidence?.concern;
  return [
    {
      gate,
      fingerprint: devCicdConcernFingerprint(gate, {
        kind: request.kind,
        summary: request.cause,
        ...(concern ? { evidence: concern } : {}),
      }),
    },
  ];
}

function newRepairSlug(tasks: readonly TaskFile[]): string {
  const used = new Set(tasks.map((task) => task.slug));
  let suffix =
    tasks.filter((task) => task.type === CICD_REPAIR_TYPE).length + 1;
  while (used.has(`cicd-repair-${suffix}`)) suffix += 1;
  return `cicd-repair-${suffix}`;
}

function findRepairEntry(
  index: CicdRepairIndex,
  tasksBySlug: ReadonlyMap<string, TaskFile>,
  keys: readonly string[],
  state: ReturnType<typeof derive>,
): CicdRepairIndexEntry | undefined {
  const matches = index.repairs.filter(
    (entry) =>
      tasksBySlug.get(entry.repairSlug)?.type === CICD_REPAIR_TYPE &&
      entry.keys.some((key) => keys.includes(key)),
  );
  return (
    matches.find(
      (entry) => !FAILED.has(state.tasks[entry.repairSlug]?.status),
    ) ?? matches[0]
  );
}

function updateRepairEntry(
  index: CicdRepairIndex,
  repairSlug: string,
  keys: readonly string[],
  source: string,
): boolean {
  let changed = false;
  const wanted = new Set(keys);
  for (const entry of index.repairs) {
    if (entry.repairSlug === repairSlug) continue;
    const kept = entry.keys.filter((key) => !wanted.has(key));
    if (kept.length !== entry.keys.length) {
      entry.keys = kept;
      changed = true;
    }
  }
  const beforeCount = index.repairs.length;
  index.repairs = index.repairs.filter(
    (entry) => entry.repairSlug === repairSlug || entry.keys.length > 0,
  );
  if (index.repairs.length !== beforeCount) changed = true;
  let target = index.repairs.find((entry) => entry.repairSlug === repairSlug);
  if (!target) {
    target = { repairSlug, keys: [], sources: [] };
    index.repairs.push(target);
    changed = true;
  }
  for (const key of keys) {
    if (target.keys.includes(key)) continue;
    target.keys.push(key);
    changed = true;
  }
  if (!target.sources.includes(source)) {
    target.sources.push(source);
    changed = true;
  }
  return changed;
}

async function recordSkips(
  runtime: KernelRuntime,
  request: OpenCicdRepairRequest,
  slug: string,
  state: ReturnType<typeof derive>,
): Promise<void> {
  const skipTests = request.skipTests ?? [];
  if (skipTests.length === 0) return;
  await addSkip(
    runtime.store,
    {
      tests: [...skipTests],
      cause: request.cause,
      concernSeq: request.concernSeq,
      repairSlug: slug,
      ...(request.repo ? { repo: request.repo } : {}),
    },
    {
      isOwnerClosed: (owner) => {
        const status = state.tasks[owner]?.status;
        return status === undefined || CLOSED.has(status);
      },
    },
  );
}

function hasEvidence(evidence: CicdRepairEvidence | undefined): boolean {
  return Boolean(
    evidence &&
      (evidence.concern ||
        evidence.pipeline ||
        evidence.pipelineRecord ||
        evidence.pipelineLog ||
        evidence.adjudicationRecord ||
        (evidence.adjudications?.length ?? 0) > 0),
  );
}

function withAdditionalEvidence(
  task: TaskFile,
  runtime: KernelRuntime,
  source: string,
  request: OpenCicdRepairRequest,
): TaskFile | undefined {
  if (!hasEvidence(request.evidence)) return undefined;
  const marker = `Additional evidence (${source}):`;
  if (task.body.includes(marker)) return undefined;
  const tests = (request.tests ?? request.skipTests ?? []).filter(
    (test) => !task.body.includes(`\`${test}\``),
  );
  const lines = [
    marker,
    evidenceBlock(runtime, request.evidence ?? {}),
    ...(tests.length > 0
      ? [tests.map((test) => `- additional test: \`${test}\``).join("\n")]
      : []),
  ];
  return { ...task, body: `${task.body.trimEnd()}\n\n${lines.join("\n")}\n` };
}

async function writeRepairTask(
  runtime: KernelRuntime,
  request: OpenCicdRepairRequest,
  slug: string,
  tests: readonly string[],
  source: string,
): Promise<void> {
  await runtime.store.tasks.write(
    {
      slug,
      title: `Repair or quarantine the CI/CD problem (${request.kind})`,
      type: CICD_REPAIR_TYPE,
      kind: "development",
      flow: "implement-review",
      deps: [],
      relatedIntentSlugs: [],
      revision: 0,
      source,
      body: renderBody(runtime, tests, request.cause, request.evidence ?? {}),
    },
    { writer: KERNEL_TASK_WRITER },
  );
}

async function openRepair(
  runtime: KernelRuntime,
  request: OpenCicdRepairRequest,
): Promise<string> {
  const tasks = await runtime.store.listTasks();
  const state = deriveForRuntime(
    runtime,
    tasks,
    await runtime.store.listRecords(),
  );
  const tests = request.tests ?? request.skipTests ?? [];
  const failures =
    request.failures && request.failures.length > 0
      ? [...request.failures]
      : fallbackFailures(runtime, request, tests);
  const keys = failureKeys(failures);
  const source = request.source ?? `cicd-concern ${request.concernSeq}`;
  const index = await readRepairIndex(runtime.store);
  const tasksBySlug = new Map(tasks.map((task) => [task.slug, task]));
  const existing = findRepairEntry(index, tasksBySlug, keys, state);
  let slug: string;
  let changed: boolean;
  if (existing && !FAILED.has(state.tasks[existing.repairSlug]?.status)) {
    slug = existing.repairSlug;
    const task = tasksBySlug.get(slug);
    if (task && !CLOSED.has(state.tasks[slug]?.status)) {
      const next = withAdditionalEvidence(task, runtime, source, request);
      if (next) {
        await runtime.store.tasks.write(next, {
          writer: KERNEL_TASK_WRITER,
        });
      }
      await recordSkips(runtime, request, slug, state);
    }
    changed = updateRepairEntry(index, slug, keys, source);
  } else {
    slug = newRepairSlug(tasks);
    await recordSkips(runtime, request, slug, state);
    await writeRepairTask(runtime, request, slug, tests, source);
    changed = updateRepairEntry(index, slug, keys, source);
  }
  if (changed) await writeRepairIndex(runtime.store, index);
  return slug;
}

/**
 * The one CI/CD repair constructor. Opens a repair for a new failure, reuses
 * the repair already owning the failure, and folds a repeat's evidence into
 * an open brief. Returns the owning repair task's slug.
 */
export async function openCicdRepair(
  runtime: KernelRuntime,
  request: OpenCicdRepairRequest,
): Promise<string> {
  return withRepairIndexLock(runtime.store.goalDir, () =>
    openRepair(runtime, request),
  );
}

/**
 * Skips `tests` for `concern` under the one repair for that failure. Returns
 * the owning repair task's slug.
 */
export async function skipAndOpenRepair(
  runtime: KernelRuntime,
  concern: OpenDevCicdConcern,
  tests: readonly string[],
  cause: string,
  evidence: CicdRepairEvidence = {},
): Promise<string> {
  const gate = resolveDevCicdGateName(runtime.configs.repo.gates, concern);
  const failures: CicdRepairFailure[] =
    tests.length > 0
      ? tests.map((test) => ({
          gate,
          test,
          fingerprint: devCicdFileFingerprint(gate, concern.kind, test),
        }))
      : [
          {
            gate,
            fingerprint: devCicdConcernFingerprint(gate, concern),
          },
        ];
  return openCicdRepair(runtime, {
    concernSeq: concern.concernSeq,
    kind: concern.kind,
    cause,
    tests,
    skipTests: tests,
    failures,
    evidence: {
      ...(concern.evidence ? { concern: concern.evidence } : {}),
      ...evidence,
    },
  });
}

/** Empties the skip entries of every repair task that has merged. */
export async function settleCicdSkips(
  runtime: KernelRuntime,
  state: ReturnType<typeof derive>,
): Promise<void> {
  const goalDir = runtime.store.goalDir;
  for (const slug of new Set(readSkips(goalDir).map((e) => e.repairSlug))) {
    if (state.tasks[slug]?.status === "merged") {
      await clearSkipsOf(runtime.store, slug);
    }
  }
}

/**
 * Skip entries whose owning repair closed without merging. They stay in force;
 * the cicd-escalation writer hands them to CICD_ARCHITECT_OWNER.
 */
export function orphanedCicdSkips(
  goalDir: string,
  state: Pick<State, "tasks">,
): CicdSkipEntry[] {
  return readSkips(goalDir).filter((entry) =>
    FAILED.has(state.tasks[entry.repairSlug]?.status),
  );
}

/**
 * Skip entries the cicd-escalation writer lists for CICD_ARCHITECT_OWNER:
 * orphaned repairs plus the plan-owned entries it handed over.
 */
export function cicdSkipsForArchitect(
  goalDir: string,
  state: Pick<State, "tasks">,
): CicdSkipEntry[] {
  return readSkips(goalDir).filter(
    (entry) =>
      entry.repairSlug === CICD_ARCHITECT_OWNER ||
      FAILED.has(state.tasks[entry.repairSlug]?.status),
  );
}

/**
 * Hands orphaned entries to the architect plan work, keeping tests and cause.
 * Returns the handed entries; empty when nothing was orphaned.
 */
export async function handOrphanedSkipsToArchitect(
  store: ArtifactStore,
  state: Pick<State, "tasks">,
): Promise<CicdSkipEntry[]> {
  return transferSkipsOwner(
    store,
    (entry) => FAILED.has(state.tasks[entry.repairSlug]?.status),
    CICD_ARCHITECT_OWNER,
  );
}
