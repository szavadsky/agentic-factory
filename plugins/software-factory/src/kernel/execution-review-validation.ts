/** Validate and resolve an execution review's delivered files and outcome. */

import type { StepEnv } from "./acceptance/types.js";
import { openTask } from "./derive.js";
import { milestoneMembers } from "./derive/shared.js";
import {
  buildItems,
  expandItem,
  itemProblem,
  readDeliveredFiles,
} from "./execution-review-items.js";
import type {
  ExecutionReviewResolution,
  ReviewCheck,
  ReviewDecision,
  ReviewItem,
} from "./execution-review-types.js";
import { partitionItemRejections } from "./pm/item-reject.js";
import {
  findingKey,
  graphFindingsOf,
  introducedFindings,
} from "./pm/reconcile.js";
import type { ExecutionReview, Outcome, State, TaskFile } from "./types.js";
import { normalizeSlug } from "./types.js";

type ReviewConcern = ExecutionReview["concerns"][number];

const PREFIX = "execution review: ";

export function isExecutionReviewFinding(finding: string): boolean {
  return finding.startsWith(PREFIX);
}

function finding(text: string): string {
  return `${PREFIX}${text}`;
}

function cancelWaiters(
  tasks: readonly TaskFile[],
  target: string,
  state: Pick<State, "tasks">,
): string[] {
  const members = milestoneMembers(tasks);
  return tasks
    .filter((task) => {
      if (task.slug === target) return false;
      if (!openTask(state.tasks[task.slug])) return false;
      if (task.deferred !== undefined) return false;
      return (
        task.deps.includes(target) ||
        task.deps.some((dep) => members.get(dep)?.includes(target) === true)
      );
    })
    .map((task) => task.slug)
    .sort();
}

async function validateItems(
  env: StepEnv,
  check: ReviewCheck,
  items: ReadonlyMap<string, ReviewItem>,
  liveTexts: ReadonlyMap<string, string>,
  addFinding: (text: string) => void,
): Promise<void> {
  for (const item of items.values()) {
    const problem = itemProblem(item, check, liveTexts);
    if (problem === undefined) continue;
    item.rejected = true;
    addFinding(problem);
  }
  for (const item of items.values()) {
    if (item.rejected) continue;
    const design = await expandItem(env, item);
    if (design.length === 0) continue;
    item.rejected = true;
    for (const text of design) addFinding(text);
  }
}

function acceptedItems(items: Iterable<ReviewItem>): ReviewItem[] {
  return [...items].filter((item) => !item.rejected && item.text !== undefined);
}

function overlayTexts(
  liveTexts: ReadonlyMap<string, string>,
  items: Iterable<ReviewItem>,
): Map<string, string> {
  const texts = new Map(liveTexts);
  for (const item of items) {
    if (item.rejected || item.text === undefined) continue;
    texts.set(item.slug, item.text);
  }
  return texts;
}

function rejectGraphBatch(
  items: Map<string, ReviewItem>,
  candidates: ReviewItem[],
  partition: ReturnType<typeof partitionItemRejections>,
  introduced: readonly string[],
  addFinding: (text: string) => void,
): void {
  const candidateSlugs = new Set(candidates.map((item) => item.slug));
  const rejected = partition.rejectedSlugs.filter((slug) =>
    candidateSlugs.has(slug),
  );
  if (rejected.length === 0) {
    for (const item of candidates) item.rejected = true;
    for (const text of [...partition.unattributable, ...introduced])
      addFinding(text);
    return;
  }
  for (const slug of rejected) {
    const item = items.get(slug);
    if (item !== undefined) item.rejected = true;
    const list =
      partition.findingsBySlug.get(slug) ??
      (partition.unattributable.length > 0
        ? partition.unattributable
        : introduced);
    for (const text of list) addFinding(text);
  }
}

async function settleGraph(
  env: StepEnv,
  check: ReviewCheck,
  liveTexts: ReadonlyMap<string, string>,
  items: Map<string, ReviewItem>,
  addFinding: (text: string) => void,
): Promise<void> {
  const baseline = new Set(
    (await graphFindingsOf(env, check.state, liveTexts)).findings.map(
      findingKey,
    ),
  );
  for (;;) {
    const texts = overlayTexts(liveTexts, items.values());
    const graph = await graphFindingsOf(env, check.state, texts);
    const introduced = introducedFindings(graph.findings, baseline);
    if (introduced.length === 0) break;
    const candidates = acceptedItems(items.values());
    if (candidates.length === 0) break;
    const partition = partitionItemRejections({
      introduced,
      findingSlugs: graph.findingSlugs,
      taskSnapshot: liveTexts,
      texts,
      tasks: graph.tasks,
    });
    rejectGraphBatch(items, candidates, partition, introduced, addFinding);
  }
}

function rejectImpossibleCancels(
  check: ReviewCheck,
  items: Iterable<ReviewItem>,
  finalTasks: readonly TaskFile[],
  addFinding: (text: string) => void,
): void {
  for (const item of items) {
    if (item.rejected || item.text !== undefined) continue;
    if (item.decision?.decision !== "cancel") continue;
    const waiters = cancelWaiters(finalTasks, item.slug, check.state);
    if (waiters.length === 0) continue;
    item.rejected = true;
    addFinding(
      `cannot cancel "${item.slug}": open task(s) ${waiters.join(", ")} wait for it`,
    );
  }
}

function concernProblem(
  entry: ReviewConcern,
  check: ReviewCheck,
  acceptedSlugs: ReadonlySet<string>,
): string | undefined {
  if (!check.concernIds.has(entry.id))
    return `concern id "${entry.id}" is not in the brief's concern list; name an id from the brief's list`;
  if (entry.action !== "task") {
    if (entry.slug === undefined) return undefined;
    return `concern ${entry.id} action ${entry.action} takes no slug; drop "${normalizeSlug(entry.slug)}"`;
  }
  const slug = entry.slug ? normalizeSlug(entry.slug) : undefined;
  if (slug === undefined || !acceptedSlugs.has(slug))
    return `concern ${entry.id} action task names "${entry.slug ?? ""}", which is not a delivered task file`;
  return undefined;
}

function validateConcerns(
  review: ExecutionReview,
  check: ReviewCheck,
  acceptedSlugs: ReadonlySet<string>,
  addFinding: (text: string) => void,
): number[] {
  const seen = new Set<string>();
  const accepted: number[] = [];
  for (const [index, entry] of review.concerns.entries()) {
    if (seen.has(entry.id)) {
      addFinding(`concern ${entry.id} is named twice; one entry per concern`);
      continue;
    }
    seen.add(entry.id);
    const problem = concernProblem(entry, check, acceptedSlugs);
    if (problem !== undefined) {
      addFinding(problem);
      continue;
    }
    accepted.push(index);
  }
  return accepted;
}

function acceptedDecisions(items: Iterable<ReviewItem>): ReviewDecision[] {
  return [...items]
    .flatMap((item) =>
      item.rejected ||
      item.decision === undefined ||
      item.decisionIndex === undefined
        ? []
        : [{ index: item.decisionIndex, decision: item.decision }],
    )
    .sort((a, b) => a.index - b.index)
    .map((entry) => entry.decision);
}

function acceptedFiles(items: Iterable<ReviewItem>): Map<string, string> {
  const files = new Map<string, string>();
  for (const item of items) {
    if (item.rejected || item.text === undefined) continue;
    files.set(item.slug, item.text);
  }
  return files;
}

export async function resolveExecutionReview(
  env: StepEnv,
  check: ReviewCheck,
  review: ExecutionReview | undefined,
): Promise<ExecutionReviewResolution> {
  if (review === undefined)
    return { files: new Map(), decisions: [], concerns: [], findings: [] };
  const liveTexts = check.taskTexts;
  const items = buildItems(env, check, review);
  const findings: string[] = [];
  const addFinding = (text: string) => {
    const line = finding(text);
    if (!findings.includes(line)) findings.push(line);
  };
  await validateItems(env, check, items, liveTexts, addFinding);
  await settleGraph(env, check, liveTexts, items, addFinding);
  const finalGraph = await graphFindingsOf(
    env,
    check.state,
    overlayTexts(liveTexts, items.values()),
  );
  rejectImpossibleCancels(check, items.values(), finalGraph.tasks, addFinding);
  const files = acceptedFiles(items.values());
  const acceptedConcerns = validateConcerns(
    review,
    check,
    new Set(files.keys()),
    addFinding,
  );
  return {
    files,
    decisions: acceptedDecisions(items.values()),
    concerns: review.concerns.filter((_, index) =>
      acceptedConcerns.includes(index),
    ),
    findings,
  };
}

export async function executionReviewFindings(
  env: StepEnv,
  check: ReviewCheck,
  review: ExecutionReview | undefined,
): Promise<string[]> {
  return (await resolveExecutionReview(env, check, review)).findings;
}

/** Findings on the delivered task files before an outcome decides on them. */
export function queuedTaskFindings(
  env: StepEnv,
  check: ReviewCheck,
): Promise<string[]> {
  const slugs = [...readDeliveredFiles(check.queueDir).keys()];
  return executionReviewFindings(env, check, {
    decisions: slugs.map((slug) => ({
      slug,
      decision: check.taskTexts.has(slug) ? "change" : "add",
      reason: "delivered",
    })),
    concerns: [],
    consult: "none",
  });
}

export function acceptedExecutionReviewOutcome(
  outcome: Outcome,
  resolution: ExecutionReviewResolution,
): Outcome {
  const review = outcome.executionReview;
  if (review === undefined) return outcome;
  return {
    ...outcome,
    executionReview: {
      ...review,
      decisions: resolution.decisions,
      concerns: resolution.concerns,
    },
  };
}
