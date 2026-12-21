/**
 * The merged-code review's skip rule: a non-steer consult with no task landing
 * since the last successful codereview (goal start when none succeeded) records
 * a skip step instead of a codereview turn. A steer-triggered consult, a
 * landing (even one later reverted) and an unresolvable review baseline each
 * keep the configured review turn.
 */
import path from "node:path";
import { git } from "../core/git/exec.js";
import { recordedGoalStartRecord } from "./baseline.js";
import { recordedPackHashes } from "./boundary-context.js";
import type { ConsultContext } from "./boundary-types.js";
import { makeCause } from "./cause.js";
import { repositoryId } from "./config/paths.js";
import { repoPathsOf } from "./integrate/landing-journal.js";
import { bySeq, scriptMeta } from "./record.js";
import type {
  GoalPaths,
  KernelRuntime,
  RefMovePlan,
  ReviewedHead,
  StepRecord,
} from "./types.js";

/** The script step a skipped merged-code review records. */
export const CODEREVIEW_SKIP_STEP = "codereview-skip";

/** The prompt a completed review turn runs; step ids are only unique per flow. */
const CODEREVIEW_PROMPT = "codereview";

/** Whether this consult is steer-triggered: an operator steer requires the review. */
function steerTriggered(context: ConsultContext): boolean {
  return (
    context.opts.launchReason === "steer" ||
    context.forArchitect.length > 0 ||
    context.forEpicArchitect.size > 0 ||
    context.steers.length > 0
  );
}

/** A completed review turn that actually ran the codereview prompt. */
function successfulCodereview(record: StepRecord): boolean {
  return (
    record.actor === "agent" &&
    record.prompt === CODEREVIEW_PROMPT &&
    record.endedAt !== undefined &&
    record.outcome?.status === "done"
  );
}

/** A development task's settled landing record; kept-land landings also write one. */
function taskLanding(record: StepRecord): boolean {
  return (
    record.step === "merge" &&
    record.endedAt !== undefined &&
    record.ok === true
  );
}

/** The goal paths of the repo rooted at `repoRoot`, when the project names it. */
function pathsForRoot(
  runtime: KernelRuntime,
  repoRoot: string,
): GoalPaths | undefined {
  return repoPathsOf(runtime).find(
    (paths) => path.resolve(paths.repoRoot) === path.resolve(repoRoot),
  );
}

/** Whether `commit` is an ancestor of (or equal to) `head` in `repoRoot`. */
async function reachableFrom(
  repoRoot: string,
  commit: string,
  head: string,
): Promise<boolean> {
  const result = await git(
    repoRoot,
    ["merge-base", "--is-ancestor", commit, head],
    { allowFail: true },
  );
  return result.code === 0;
}

/** Whether `commit` is an ancestor of (or equal to) a repo's integration branch. */
async function onIntegrationBranch(
  paths: GoalPaths,
  commit: string,
): Promise<boolean> {
  return reachableFrom(paths.repoRoot, commit, paths.integrationBranch);
}

/** Each repo's current integration branch head commit, when resolvable. */
export async function integrationHeads(
  runtime: KernelRuntime,
): Promise<ReviewedHead[]> {
  const heads: ReviewedHead[] = [];
  for (const paths of repoPathsOf(runtime)) {
    const resolved = await git(
      paths.repoRoot,
      [
        "rev-parse",
        "--verify",
        "--quiet",
        `${paths.integrationBranch}^{commit}`,
      ],
      { allowFail: true },
    );
    if (resolved.code !== 0) continue;
    const commit = resolved.stdout.trim();
    if (commit.length > 0) heads.push({ repoRoot: paths.repoRoot, commit });
  }
  return heads;
}

/** Whether a landing's commit is already on an integration branch of any repo. */
async function commitPublished(
  runtime: KernelRuntime,
  commit: string,
): Promise<boolean> {
  for (const paths of repoPathsOf(runtime)) {
    if (await onIntegrationBranch(paths, commit)) return true;
  }
  return false;
}

/**
 * Whether a crash-interrupted merge already published a planned ref move. The
 * integration ref can move before the merge record seals `ok: true`, leaving
 * an open or `ok: false` record that still accounts for a landed change.
 */
async function publishedMerge(
  runtime: KernelRuntime,
  record: StepRecord,
): Promise<boolean> {
  const moves = record.refMoves ?? [];
  for (const move of moves) {
    const owner = pathsForRoot(runtime, move.repoRoot);
    if (owner !== undefined && (await onIntegrationBranch(owner, move.to)))
      return true;
  }
  const commit = record.commit;
  const moveChecked =
    commit !== undefined &&
    moves.some(
      (move) =>
        move.to === commit &&
        pathsForRoot(runtime, move.repoRoot) !== undefined,
    );
  if (commit === undefined || moveChecked) return false;
  return await commitPublished(runtime, commit);
}

/** Whether a ref move is currently published on its owning repo and absent from `lastReview`'s head. */
async function movePublishedAfterReview(
  runtime: KernelRuntime,
  lastReview: StepRecord,
  move: RefMovePlan,
): Promise<boolean> {
  const owner = pathsForRoot(runtime, move.repoRoot);
  if (owner === undefined || !(await onIntegrationBranch(owner, move.to)))
    return false;
  if (!isIntegrationRef(owner, move.ref)) return true;
  const head = reviewedHeadFor(lastReview, owner.repoRoot);
  return (
    head === undefined || !(await reachableFrom(owner.repoRoot, move.to, head))
  );
}

/** Whether a commit is currently published on a repo whose `lastReview` head does not reach it. */
async function commitPublishedAfterReview(
  runtime: KernelRuntime,
  lastReview: StepRecord,
  commit: string,
): Promise<boolean> {
  for (const paths of repoPathsOf(runtime)) {
    if (!(await onIntegrationBranch(paths, commit))) continue;
    const head = reviewedHeadFor(lastReview, paths.repoRoot);
    if (
      head === undefined ||
      !(await reachableFrom(paths.repoRoot, commit, head))
    )
      return true;
  }
  return false;
}

/**
 * Whether an unsettled merge record predating `lastReview` has a published move
 * or commit that was not yet reachable from the owning repo's integration head
 * when `lastReview` started.
 */
async function publishedAfterReview(
  runtime: KernelRuntime,
  lastReview: StepRecord,
  record: StepRecord,
): Promise<boolean> {
  if (taskLanding(record)) return false;
  if (!lastReview.reviewedHeads || lastReview.reviewedHeads.length === 0)
    return true;
  const moves = record.refMoves ?? [];
  for (const move of moves) {
    if (await movePublishedAfterReview(runtime, lastReview, move)) return true;
  }
  const commit = record.commit;
  const moveChecked =
    commit !== undefined &&
    moves.some(
      (move) =>
        move.to === commit &&
        pathsForRoot(runtime, move.repoRoot) !== undefined,
    );
  if (commit === undefined || moveChecked) return false;
  return commitPublishedAfterReview(runtime, lastReview, commit);
}

/** Task landings in record order: settled landings and published crash landings. */
async function landingsOf(
  runtime: KernelRuntime,
  records: readonly StepRecord[],
): Promise<StepRecord[]> {
  const landings: StepRecord[] = [];
  for (const record of records) {
    if (record.step !== "merge") continue;
    if (taskLanding(record) || (await publishedMerge(runtime, record)))
      landings.push(record);
  }
  return landings;
}

/** Stable key for one journaled ref move. */
function refMoveKey(move: RefMovePlan): string {
  return `${path.resolve(move.repoRoot)}\0${move.ref}\0${move.from}\0${move.to}`;
}

/** Whether a ref name addresses the owning repo's integration branch. */
function isIntegrationRef(owner: GoalPaths, ref: string): boolean {
  return (
    ref === owner.integrationBranch ||
    ref === `refs/heads/${owner.integrationBranch}`
  );
}

/** The repo's recorded integration head when `review` started, if any. */
function reviewedHeadFor(
  review: StepRecord,
  repoRoot: string,
): string | undefined {
  const resolved = path.resolve(repoRoot);
  return review.reviewedHeads?.find(
    (entry) => path.resolve(entry.repoRoot) === resolved,
  )?.commit;
}

/** Whether `commit` matches a prior record of the same task and was reachable at `heads`. */
async function commitCovered(
  runtime: KernelRuntime,
  matchingPriors: readonly StepRecord[],
  heads: readonly ReviewedHead[],
  commit: string,
): Promise<boolean> {
  if (!matchingPriors.some((prior) => prior.commit === commit)) return false;
  for (const entry of heads) {
    const owner = pathsForRoot(runtime, entry.repoRoot);
    if (owner === undefined) continue;
    if (await reachableFrom(owner.repoRoot, commit, entry.commit)) return true;
  }
  return false;
}

/** Whether every journaled move matches a prior record and was reachable at review start. */
async function refMovesCovered(
  runtime: KernelRuntime,
  matchingPriors: readonly StepRecord[],
  lastReview: StepRecord,
  moves: readonly RefMovePlan[],
): Promise<boolean> {
  const priorMoves = new Set(
    matchingPriors.flatMap((prior) => (prior.refMoves ?? []).map(refMoveKey)),
  );
  for (const move of moves) {
    if (!priorMoves.has(refMoveKey(move))) return false;
    const owner = pathsForRoot(runtime, move.repoRoot);
    if (owner === undefined || !isIntegrationRef(owner, move.ref)) return false;
    const head = reviewedHeadFor(lastReview, owner.repoRoot);
    if (head === undefined) return false;
    if (!(await reachableFrom(owner.repoRoot, move.to, head))) return false;
  }
  return true;
}

/**
 * Whether a post-review merge record only confirms a landing already recorded
 * before `lastReview` and already published on its owning repo's integration
 * branch when `lastReview` started (for example, `recoverJournalMerge` or
 * `recoverPlannedCommit` settling a crash-published merge).
 */
async function alreadyReviewedLanding(
  runtime: KernelRuntime,
  before: readonly StepRecord[],
  lastReview: StepRecord,
  record: StepRecord,
): Promise<boolean> {
  const heads = lastReview.reviewedHeads;
  if (!heads || heads.length === 0 || record.slug === undefined) return false;
  const matchingPriors = before.filter((prior) => prior.slug === record.slug);
  if (matchingPriors.length === 0) return false;

  const moves = record.refMoves ?? [];
  if (moves.length > 0) {
    if (!(await refMovesCovered(runtime, matchingPriors, lastReview, moves)))
      return false;
    if (
      record.commit === undefined ||
      moves.some((move) => move.to === record.commit)
    )
      return true;
  }

  return record.commit !== undefined
    ? commitCovered(runtime, matchingPriors, heads, record.commit)
    : false;
}

/** A review baseline commit and, when known, the repo that owns it. */
interface Baseline {
  commit: string;
  repoRoot?: string;
}

/** The baseline a landing anchors: its commit in the repo its ref move names. */
function landingBaseline(record: StepRecord): Baseline | undefined {
  const commit = record.commit;
  if (commit === undefined) return undefined;
  const move = record.refMoves?.find((candidate) => candidate.to === commit);
  return move === undefined ? { commit } : { commit, repoRoot: move.repoRoot };
}

/**
 * Resolves a review baseline to a commit on its owning repo's integration
 * branch. A baseline without a known owner repo is looked up in every repo; a
 * missing, unresolvable or no-longer-ancestor baseline cannot anchor the skip,
 * so the review runs.
 */
async function resolvedBaseline(
  runtime: KernelRuntime,
  baseline: Baseline,
): Promise<string | undefined> {
  const owners =
    baseline.repoRoot === undefined
      ? repoPathsOf(runtime)
      : [pathsForRoot(runtime, baseline.repoRoot)].filter(
          (paths): paths is GoalPaths => paths !== undefined,
        );
  for (const paths of owners) {
    const resolved = await git(
      paths.repoRoot,
      ["rev-parse", "--verify", "--quiet", `${baseline.commit}^{commit}`],
      { allowFail: true },
    );
    if (resolved.code !== 0) continue;
    const commit = resolved.stdout.trim();
    if (await onIntegrationBranch(paths, commit)) return commit;
  }
  return undefined;
}

/** Splits landings into those covered by `lastReview` and those still needing review. */
async function classifyLandings(
  runtime: KernelRuntime,
  landings: readonly StepRecord[],
  lastReview: StepRecord,
): Promise<{ before: StepRecord[]; since: StepRecord[] }> {
  const before: StepRecord[] = [];
  const since: StepRecord[] = [];
  for (const landing of landings) {
    const order = bySeq(landing, lastReview);
    if (order < 0) {
      const target = (await publishedAfterReview(runtime, lastReview, landing))
        ? since
        : before;
      target.push(landing);
    } else if (
      order > 0 &&
      !(await alreadyReviewedLanding(runtime, before, lastReview, landing))
    ) {
      since.push(landing);
    }
  }
  return { before, since };
}

/**
 * Records and reports the skip when this codereview step may be skipped; returns
 * false when the configured review turn must run.
 */
export async function skipCodereview(
  context: ConsultContext,
): Promise<boolean> {
  if (steerTriggered(context)) return false;
  const records = [...context.records].sort(bySeq);
  const landings = await landingsOf(context.runtime, records);
  const lastReview = records.filter(successfulCodereview).at(-1);
  const goalStart = async (): Promise<Baseline | undefined> => {
    const hash = (
      await recordedPackHashes(
        context.runtime.store,
        context.records,
        context.iteration,
      )
    ).goalStartHash;
    if (hash === undefined) return undefined;
    const record = recordedGoalStartRecord(context.records);
    if (record?.base !== hash || record.repo === undefined) {
      return { commit: hash, repoRoot: context.runtime.paths.repoRoot };
    }
    const owner = repoPathsOf(context.runtime).find(
      (paths) => repositoryId(paths.repoRoot) === record.repo,
    );
    return owner === undefined
      ? undefined
      : { commit: hash, repoRoot: owner.repoRoot };
  };

  let baseline: () => Promise<Baseline | undefined>;
  let since: StepRecord[];
  let where: string;
  if (lastReview) {
    const classified = await classifyLandings(
      context.runtime,
      landings,
      lastReview,
    );
    since = classified.since;
    const lastLanding = classified.before.at(-1);
    baseline = async () =>
      (lastLanding ? landingBaseline(lastLanding) : undefined) ??
      (await goalStart());
    where = `the last successful codereview (record seq ${lastReview.seq})`;
  } else {
    since = landings;
    baseline = goalStart;
    where = "goal start";
  }
  if (since.length > 0) return false;
  const anchor = await baseline();
  if (anchor === undefined) return false;
  const resolved = await resolvedBaseline(context.runtime, anchor);
  if (resolved === undefined) return false;

  await context.runtime.store.appendRecord(
    scriptMeta(context.iteration, CODEREVIEW_SKIP_STEP),
    {
      ok: true,
      cause: makeCause(
        "note",
        `skipped: no task landing since ${where} (baseline ${resolved.slice(0, 10)})`,
      ),
    },
  );
  return true;
}
