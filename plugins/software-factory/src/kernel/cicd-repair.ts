/**
 * The kernel-authored CI/CD repair task. After an unblock turn skips tests the
 * kernel writes one `cicd-repair` task from a shipped template, never through a
 * PM turn: the one-open bound and the cause must not depend on one. A later
 * concern while it is open adds its skips to the same task. The skip-and-repair
 * path (`skipAndOpenRepair`) is joined by `openCicdRepair` for a `cannot close`
 * verdict: that opens an emergency repair/quarantine task with no tests skipped.
 */
import fs from "node:fs";
import path from "node:path";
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
  type CicdSkipEntry,
} from "./cicd-repair-types.js";
import { packageRoot } from "./config.js";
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
import type { CicdConcernKind } from "./types/outcome.js";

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

/** The repair task still open, if any; at most one exists at a time. */
function openRepair(
  tasks: readonly TaskFile[],
  state: ReturnType<typeof derive>,
): TaskFile | undefined {
  return tasks.find(
    (task) =>
      task.type === CICD_REPAIR_TYPE &&
      !CLOSED.has(state.tasks[task.slug]?.status),
  );
}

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

/**
 * Skips `tests` for `concern` and makes sure exactly one repair task is open to
 * own them. Returns the owning repair task's slug.
 */
export async function skipAndOpenRepair(
  runtime: KernelRuntime,
  concern: OpenDevCicdConcern,
  tests: readonly string[],
  cause: string,
  evidence: CicdRepairEvidence = {},
): Promise<string> {
  const tasks = await runtime.store.listTasks();
  const state = deriveForRuntime(
    runtime,
    tasks,
    await runtime.store.listRecords(),
  );
  const open = openRepair(tasks, state);
  const slug =
    open?.slug ??
    `cicd-repair-${tasks.filter((task) => task.type === CICD_REPAIR_TYPE).length + 1}`;
  const isOwnerClosed = (owner: string): boolean => {
    const status = state.tasks[owner]?.status;
    return status === undefined || CLOSED.has(status);
  };
  await addSkip(
    runtime.store,
    {
      tests: [...tests],
      cause,
      concernSeq: concern.concernSeq,
      repairSlug: slug,
    },
    { isOwnerClosed },
  );
  if (open) return slug;
  await runtime.store.tasks.write(
    {
      slug,
      title: `Repair the tests the CI/CD unblock turn skipped (${concern.kind})`,
      type: CICD_REPAIR_TYPE,
      kind: "development",
      flow: "implement-review",
      deps: [],
      relatedIntentSlugs: [],
      revision: 0,
      source: `cicd-concern ${concern.concernSeq}`,
      body: renderBody(runtime, tests, cause, {
        ...(concern.evidence ? { concern: concern.evidence } : {}),
        ...evidence,
      }),
    },
    { writer: KERNEL_TASK_WRITER },
  );
  return slug;
}

/**
 * Opens the one `cicd-repair` task for a `cannot close` verdict, without
 * skipping any tests. Returns the already-open repair's slug when one exists.
 */
export async function openCicdRepair(
  runtime: KernelRuntime,
  request: {
    concernSeq: number;
    kind: CicdConcernKind;
    cause: string;
    tests?: readonly string[];
    source?: string;
    evidence?: CicdRepairEvidence;
  },
): Promise<string> {
  const tasks = await runtime.store.listTasks();
  const state = deriveForRuntime(
    runtime,
    tasks,
    await runtime.store.listRecords(),
  );
  const open = openRepair(tasks, state);
  if (open) return open.slug;
  const usedSlugs = new Set(tasks.map((task) => task.slug));
  let suffix =
    tasks.filter((task) => task.type === CICD_REPAIR_TYPE).length + 1;
  while (usedSlugs.has(`cicd-repair-${suffix}`)) suffix += 1;
  const slug = `cicd-repair-${suffix}`;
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
      source: request.source ?? `cicd-concern ${request.concernSeq}`,
      body: renderBody(
        runtime,
        request.tests ?? [],
        request.cause,
        request.evidence ?? {},
      ),
    },
    { writer: KERNEL_TASK_WRITER },
  );
  return slug;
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
