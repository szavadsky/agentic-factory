/** Validate and resolve an execution review's delivered files and outcome. */

import type { StepEnv } from "./acceptance/types.js";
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
import type { ExecutionReview, Outcome, State } from "./types.js";
import { normalizeSlug } from "./types.js";

type ReviewConcern = ExecutionReview["concerns"][number];

const PREFIX = "execution review: ";

export function isExecutionReviewFinding(finding: string): boolean {
  return finding.startsWith(PREFIX);
}

function finding(text: string): string {
  return `${PREFIX}${text}`;
}

/** The live state with the accepted cancellations carried out. */
function withCancels(state: State, cancels: readonly ReviewItem[]): State {
  const tasks = { ...state.tasks };
  for (const { slug } of cancels) {
    const task = tasks[slug];
    if (task !== undefined) tasks[slug] = { ...task, status: "cancelled" };
  }
  return { ...state, tasks };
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

function acceptedCancels(items: Iterable<ReviewItem>): ReviewItem[] {
  return [...items].filter((item) => !item.rejected && item.text === undefined);
}

/** Takes back the cancellations an open task cannot do without; false when none is to blame. */
function rejectCancels(
  cancels: readonly ReviewItem[],
  introduced: readonly string[],
  addFinding: (text: string) => void,
): boolean {
  let rejected = false;
  for (const item of cancels) {
    const broken = introduced.filter((text) =>
      [item.slug, item.before?.milestone].some(
        (name) => name !== undefined && text.includes(`"${name}"`),
      ),
    );
    if (broken.length === 0) continue;
    item.rejected = true;
    rejected = true;
    addFinding(`cannot cancel "${item.slug}": ${broken.join("; ")}`);
  }
  return rejected;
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
    const cancels = acceptedCancels(items.values());
    const graph = await graphFindingsOf(
      env,
      withCancels(check.state, cancels),
      texts,
    );
    const introduced = introducedFindings(graph.findings, baseline);
    if (introduced.length === 0) break;
    if (rejectCancels(cancels, introduced, addFinding)) continue;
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

function concernProblem(
  entry: ReviewConcern,
  check: ReviewCheck,
  accepted: ReadonlyMap<string, ReviewItem>,
): string | undefined {
  if (!check.concernIds.has(entry.id))
    return `concern id "${entry.id}" is not in the brief's concern list; name an id from the brief's list`;
  if (entry.action !== "task") {
    if (entry.slug === undefined) return undefined;
    return `concern ${entry.id} action ${entry.action} takes no slug; drop "${normalizeSlug(entry.slug)}"`;
  }
  const slug = entry.slug ? normalizeSlug(entry.slug) : undefined;
  const task = slug === undefined ? undefined : accepted.get(slug)?.task;
  if (task === undefined)
    return `concern ${entry.id} action task names "${entry.slug ?? ""}", which is not a delivered task file`;
  if (!task.concerns?.includes(entry.id))
    return `concern ${entry.id} goes into task "${slug}", which does not cite it; add the id to the task's concerns`;
  return undefined;
}

function validateConcerns(
  review: ExecutionReview,
  check: ReviewCheck,
  accepted: ReadonlyMap<string, ReviewItem>,
  addFinding: (text: string) => void,
): number[] {
  const seen = new Set<string>();
  const kept: number[] = [];
  for (const [index, entry] of review.concerns.entries()) {
    if (seen.has(entry.id)) {
      addFinding(`concern ${entry.id} is named twice; one entry per concern`);
      continue;
    }
    seen.add(entry.id);
    const problem = concernProblem(entry, check, accepted);
    if (problem !== undefined) {
      addFinding(problem);
      continue;
    }
    kept.push(index);
  }
  return kept;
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
  review: ExecutionReview,
): Promise<ExecutionReviewResolution> {
  const liveTexts = check.taskTexts;
  const items = buildItems(env, check, review);
  const findings: string[] = [];
  const addFinding = (text: string) => {
    const line = finding(text);
    if (!findings.includes(line)) findings.push(line);
  };
  await validateItems(env, check, items, liveTexts, addFinding);
  await settleGraph(env, check, liveTexts, items, addFinding);
  const files = acceptedFiles(items.values());
  const acceptedConcerns = validateConcerns(
    review,
    check,
    new Map(acceptedItems(items.values()).map((item) => [item.slug, item])),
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
  outcome: Outcome | undefined,
): Promise<string[]> {
  if (outcome?.status !== "done") return [];
  const review = outcome.executionReview;
  if (review === undefined)
    return [
      finding(
        "the outcome carries no executionReview; when nothing changes, give empty lists and consult none",
      ),
    ];
  return (await resolveExecutionReview(env, check, review)).findings;
}

/** Findings on the delivered task files before an outcome decides on them. */
export async function queuedTaskFindings(
  env: StepEnv,
  check: ReviewCheck,
): Promise<string[]> {
  const slugs = [...readDeliveredFiles(check.queueDir).keys()];
  const { findings } = await resolveExecutionReview(env, check, {
    decisions: slugs.map((slug) => ({
      slug,
      decision: check.taskTexts.has(slug) ? "change" : "add",
      reason: "delivered",
    })),
    concerns: [],
    consult: "none",
  });
  return findings;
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
