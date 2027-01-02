/** Validate and resolve an execution review's delivered files and outcome. */

import { errorMessage } from "../core/text.js";
import type { StepEnv } from "./acceptance/types.js";
import { openTask } from "./derive.js";
import { milestoneMembers } from "./derive/shared.js";
import {
  expandItem,
  type Item,
  itemProblem,
  readDeliveredFiles,
  type ReviewCheck,
  type ReviewDecision,
} from "./execution-review-items.js";
import { partitionItemRejections } from "./pm/item-reject.js";
import {
  findingKey,
  graphFindingsOf,
  introducedFindings,
} from "./pm/reconcile.js";
import { parseTaskFile, TaskFileError } from "./tasks.js";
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

export interface ExecutionReviewResolution {
  files: Map<string, string>;
  decisions: ReviewDecision[];
  concerns: ReviewConcern[];
  findings: string[];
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

function buildItems(
  env: StepEnv,
  check: ReviewCheck,
  review: ExecutionReview,
): Map<string, Item> {
  const taskTypes = env.configs.process.taskTypes;
  const decisions = new Map<
    string,
    { count: number; decision: ReviewDecision; index: number }
  >();
  for (const [index, raw] of review.decisions.entries()) {
    const slug = normalizeSlug(raw.slug);
    const cur = decisions.get(slug);
    decisions.set(slug, {
      count: (cur?.count ?? 0) + 1,
      decision: cur?.decision ?? raw,
      index: cur?.index ?? index,
    });
  }
  const items = new Map<string, Item>();
  const itemFor = (slug: string): Item => {
    const existing = items.get(slug);
    if (existing) return existing;
    const info = decisions.get(slug);
    const item: Item = {
      slug,
      before: liveTask(check.taskTexts.get(slug), slug, taskTypes),
      decisionCount: info?.count ?? 0,
      rejected: false,
    };
    if (info !== undefined) {
      item.decision = info.decision;
      item.decisionIndex = info.index;
    }
    items.set(slug, item);
    return item;
  };
  for (const [slug, text] of readDeliveredFiles(check.queueDir)) {
    const item = itemFor(slug);
    item.text = text;
    try {
      item.task = parseTaskFile(text, slug, taskTypes);
    } catch (err) {
      item.parseError =
        err instanceof TaskFileError ? err.message : errorMessage(err);
    }
  }
  for (const slug of decisions.keys()) itemFor(slug);
  return items;
}

function liveTask(
  text: string | undefined,
  slug: string,
  taskTypes: StepEnv["configs"]["process"]["taskTypes"],
): TaskFile | undefined {
  if (text === undefined) return undefined;
  try {
    return parseTaskFile(text, slug, taskTypes);
  } catch {
    return undefined;
  }
}

export async function resolveExecutionReview(
  env: StepEnv,
  check: ReviewCheck,
  outcome: Outcome | undefined,
): Promise<ExecutionReviewResolution> {
  const review = outcome?.executionReview;
  if (review === undefined)
    return { files: new Map(), decisions: [], concerns: [], findings: [] };
  const liveTexts = check.taskTexts;
  const items = buildItems(env, check, review);
  const findings: string[] = [];
  const addFinding = (text: string) => {
    const line = finding(text);
    if (!findings.includes(line)) findings.push(line);
  };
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
  const accepted = () =>
    [...items.values()].filter(
      (item) => !item.rejected && item.text !== undefined,
    );
  const overlayTexts = (): Map<string, string> => {
    const texts = new Map(liveTexts);
    for (const item of accepted()) {
      if (item.text !== undefined) texts.set(item.slug, item.text);
    }
    return texts;
  };
  const baseline = new Set(
    (await graphFindingsOf(env, check.state, liveTexts)).findings.map(
      findingKey,
    ),
  );
  for (;;) {
    const texts = overlayTexts();
    const graph = await graphFindingsOf(env, check.state, texts);
    const introduced = introducedFindings(graph.findings, baseline);
    if (introduced.length === 0) break;
    const candidates = accepted();
    if (candidates.length === 0) break;
    const partition = partitionItemRejections({
      introduced,
      findingSlugs: graph.findingSlugs,
      taskSnapshot: liveTexts,
      texts,
      tasks: graph.tasks,
    });
    const candidateSlugs = new Set(candidates.map((item) => item.slug));
    const rejected = partition.rejectedSlugs.filter((slug) =>
      candidateSlugs.has(slug),
    );
    if (rejected.length === 0) {
      for (const item of candidates) item.rejected = true;
      for (const text of [...partition.unattributable, ...introduced])
        addFinding(text);
      break;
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
  const finalGraph = await graphFindingsOf(env, check.state, overlayTexts());
  for (const item of items.values()) {
    if (item.rejected || item.text !== undefined) continue;
    if (item.decision?.decision !== "cancel") continue;
    const waiters = cancelWaiters(finalGraph.tasks, item.slug, check.state);
    if (waiters.length === 0) continue;
    item.rejected = true;
    addFinding(
      `cannot cancel "${item.slug}": open task(s) ${waiters.join(", ")} wait for it`,
    );
  }
  const acceptedSlugs = new Set(accepted().map((item) => item.slug));
  const seen = new Set<string>();
  const acceptedConcern = new Set<number>();
  for (const [index, entry] of review.concerns.entries()) {
    if (!check.concernIds.has(entry.id)) {
      addFinding(
        `concern id "${entry.id}" is not in the brief's concern list; name an id from the brief's list`,
      );
      continue;
    }
    if (seen.has(entry.id)) {
      addFinding(`concern ${entry.id} is named twice; one entry per concern`);
      continue;
    }
    seen.add(entry.id);
    if (entry.action === "task") {
      const slug = entry.slug ? normalizeSlug(entry.slug) : undefined;
      if (slug === undefined || !acceptedSlugs.has(slug)) {
        addFinding(
          `concern ${entry.id} action task names "${entry.slug ?? ""}", which is not a delivered task file`,
        );
        continue;
      }
    } else if (entry.slug !== undefined) {
      addFinding(
        `concern ${entry.id} action ${entry.action} takes no slug; drop "${normalizeSlug(entry.slug)}"`,
      );
      continue;
    }
    acceptedConcern.add(index);
  }
  const decisions = [...items.values()]
    .flatMap((item) =>
      item.rejected ||
      item.decision === undefined ||
      item.decisionIndex === undefined
        ? []
        : [{ index: item.decisionIndex, decision: item.decision }],
    )
    .sort((a, b) => a.index - b.index)
    .map((entry) => entry.decision);
  const files = new Map<string, string>();
  for (const item of accepted()) {
    if (item.text !== undefined) files.set(item.slug, item.text);
  }
  return {
    files,
    decisions,
    concerns: review.concerns.filter((_, index) => acceptedConcern.has(index)),
    findings,
  };
}

export async function executionReviewFindings(
  env: StepEnv,
  check: ReviewCheck,
  outcome: Outcome | undefined,
): Promise<string[]> {
  return (await resolveExecutionReview(env, check, outcome)).findings;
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
