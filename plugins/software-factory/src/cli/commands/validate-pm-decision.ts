/** PM decision-rule validation: `factory validate` on a stall or plan-check PM outcome runs the same decision rules the PM ladder enforces, reconstructed from the goal tree beside the record. */

import path from "node:path";
import { presentedText } from "../../kernel/agent/launch-folder-records.js";
import { DEFAULT_PARK_AMENDS, loadRunConfig } from "../../kernel/config.js";
import { openConcernIds } from "../../kernel/context-pack/misc.js";
import { derive, knownDebtIds } from "../../kernel/derive.js";
import { planCheckProvenance, stallProvenance } from "../../kernel/mailbox.js";
import { isFollowUpReviewCheck } from "../../kernel/plan-check-predicates.js";
import { concernTexts } from "../../kernel/pm/concern-fold.js";
import { concernWrites } from "../../kernel/pm/routes/concern-funnel.js";
import type { ConcernWrites } from "../../kernel/pm/routes/concern-funnel-types.js";
import {
  readNextTurnSnapshot,
  readTurnSnapshot,
} from "../../kernel/pm/turn-snapshot.js";
import {
  amendsUsed,
  decisionFindings,
  heldSlugs,
  planCheckDecisionOf,
} from "../../kernel/pm/validation.js";
import type {
  Outcome,
  PlanCheckFollowUp,
  PlanCheckRouteEntry,
  ProcessConfig,
  StallDecision,
  StallRouteEntry,
  State,
  StepRecord,
  TaskFile,
} from "../../kernel/types.js";
import { TECH_LEAD_STEP } from "../../kernel/steps.js";
import { parseTaskFile } from "../../kernel/tasks.js";
import { repoConfigDir } from "./validate-files.js";
import { recordGoalTree, recordLocation } from "./validate-plan-check.js";

/** The tech lead follow-ups of the latest plan-check record before this outcome. */
function latestFollowUps(records: readonly StepRecord[]): PlanCheckFollowUp[] {
  const checks = records
    .filter(
      (record) =>
        record.actor === "agent" &&
        record.step === TECH_LEAD_STEP &&
        !isFollowUpReviewCheck(record) &&
        record.outcome?.planCheck,
    )
    .sort((a, b) => a.seq - b.seq);
  return checks.at(-1)?.outcome?.planCheck?.followUps ?? [];
}

/** The goal-tree facts both decision branches judge against. */
interface DecisionContext {
  iteration: number;
  before: ReadonlyMap<string, string> | undefined;
  /** Slugs absent from the turn snapshot and the next later snapshot. */
  createdLater: ReadonlySet<string>;
  parkAmends: number;
  state: State;
  texts: ReadonlyMap<string, string>;
  bySlug: ReadonlyMap<string, TaskFile>;
  tasks: readonly TaskFile[];
  records: readonly StepRecord[];
  used: ReadonlyMap<string, number>;
  held: ReadonlyMap<string, string>;
  taskTypes: ProcessConfig["taskTypes"];
  /** Slugs whose snapshot edit a fold owns; their edits draw no amend finding. */
  folded: ReadonlySet<string>;
  /** Fold findings judged on the snapshot, shared by the stall and concerns branches. */
  foldFindings: readonly string[];
}

/** The shared decisionFindings input both branches build. */
function decisionInput(
  ctx: DecisionContext,
  turn: "stall" | "concerns" | "plan-check",
  slugs: string[],
  decisionOf: ReadonlyMap<string, StallDecision>,
  created: readonly TaskFile[],
  credits: ReadonlyMap<string, readonly string[]>,
  fixed: ReadonlySet<string>,
) {
  return {
    turn,
    slugs,
    decisionOf,
    state: ctx.state,
    before: ctx.before,
    texts: ctx.texts,
    bySlug: ctx.bySlug,
    taskTypes: ctx.taskTypes,
    created,
    credits,
    fixed,
    amendsUsed: ctx.used,
    parkAmends: ctx.parkAmends,
    held: ctx.held,
  };
}

/** The snapshot's parsed tasks, skipping entries that no longer parse. */
function parsedSnapshotTasks(
  before: ReadonlyMap<string, string>,
  taskTypes: ProcessConfig["taskTypes"],
): TaskFile[] {
  const tasks: TaskFile[] = [];
  for (const [slug, text] of before) {
    try {
      tasks.push(parseTaskFile(text, slug, taskTypes));
    } catch {}
  }
  return tasks;
}

/**
 * The fold writes judged on the turn snapshot: the same checks the stall
 * ladder runs before it accepts a rung (brief text and validity ask,
 * pending-or-ready unstarted target, fold-only edits), against the open
 * concerns and debts of the records before this outcome.
 */
function snapshotFoldWrites(input: {
  iteration: number;
  state: State;
  before: ReadonlyMap<string, string>;
  tasks: readonly TaskFile[];
  records: readonly StepRecord[];
  taskTypes: ProcessConfig["taskTypes"];
  present: (text: string) => string;
}): ConcernWrites {
  const snapshot = parsedSnapshotTasks(input.before, input.taskTypes);
  const snapshotBySlug = new Map(snapshot.map((task) => [task.slug, task]));
  const gained = input.tasks.flatMap((task) =>
    (task.concerns ?? []).filter(
      (key) => !(snapshotBySlug.get(task.slug)?.concerns ?? []).includes(key),
    ),
  );
  const keys = new Set<string>([
    ...openConcernIds(input.records, snapshot),
    ...knownDebtIds(input.records),
  ]);
  const texts = concernTexts(
    input.records,
    new Set([...keys, ...gained]),
    input.present,
  );
  return concernWrites({
    iteration: input.iteration,
    state: input.state,
    before: input.before,
    tasks: input.tasks,
    keys,
    texts,
    taskTypes: input.taskTypes,
  });
}

/** Stall routes judged as of this outcome's turn. */
function judgeStallRoutes(
  ctx: DecisionContext,
  routes: readonly StallRouteEntry[],
): string[] {
  const decisionOf = new Map<string, StallDecision>(
    routes.map((entry) => [entry.slug, entry.action]),
  );
  const created = ctx.tasks.filter(
    (task) =>
      stallProvenance(task.source) === String(ctx.iteration) &&
      !decisionOf.has(task.slug) &&
      !ctx.before?.has(task.slug) &&
      !ctx.createdLater.has(task.slug),
  );
  return [
    ...ctx.foldFindings,
    ...decisionFindings(
      decisionInput(
        ctx,
        "stall",
        [...decisionOf.keys()].sort(),
        decisionOf,
        created,
        new Map(),
        ctx.folded,
      ),
    ),
  ];
}

/**
 * A concern-only proposal, judged on its turn snapshot even without routes:
 * the fold findings, plus the decision rules for a turn with no slugs to
 * route, where an edit the fold credit does not own is unamended.
 */
function judgeConcernOnly(ctx: DecisionContext): string[] {
  return [
    ...ctx.foldFindings,
    ...decisionFindings(
      decisionInput(ctx, "concerns", [], new Map(), [], new Map(), ctx.folded),
    ),
  ];
}

/**
 * Whether the turn-start snapshot lists `dep` on `slug`: drop credit needs
 * turn-start evidence; undefined keeps the pre-snapshot fallback.
 */
function snapshotListedDep(
  ctx: DecisionContext,
  slug: string,
  dep: string,
): boolean | undefined {
  if (!ctx.before) return undefined;
  const text = ctx.before.get(slug);
  if (text === undefined) return false;
  try {
    return parseTaskFile(text, slug, ctx.taskTypes).deps.includes(dep);
  } catch {
    return false;
  }
}

/** Plan-check routes judged as of this outcome's turn. */
function judgePlanCheckRoutes(
  ctx: DecisionContext,
  routes: readonly PlanCheckRouteEntry[],
): string[] {
  const followUps = latestFollowUps(ctx.records);
  if (followUps.length === 0) return [];
  const actionOf = new Map(routes.map((entry) => [entry.slug, entry.action]));
  const decisionOf = planCheckDecisionOf(followUps, actionOf);
  const slugs = [
    ...new Set(
      followUps.filter((item) => item.kind !== "new").map((item) => item.slug),
    ),
  ].sort();
  const fresh = new Set(
    followUps.filter((item) => item.kind === "new").map((item) => item.slug),
  );
  const credits = new Map<string, string[]>();
  const credit = (slug: string, by: string): void => {
    const list = credits.get(slug) ?? [];
    list.push(by);
    credits.set(slug, list);
  };
  const depRewrites = new Set<string>();
  for (const task of ctx.tasks) {
    if (fresh.has(task.slug)) continue;
    const claim = followUps.find(
      (item) => item.kind === "missing-dep" && item.dep === task.slug,
    );
    if (claim && planCheckProvenance(task.source) === String(ctx.iteration)) {
      depRewrites.add(task.slug);
      if (actionOf.get(claim.slug) === "continue") {
        credit(claim.slug, task.slug);
      }
    }
  }
  const depFixed = new Set<string>();
  // A missing-dep continue that dropped the dead dep owns its claim the same
  // way the ladder's dep fix does: the dep is gone from the slug's list, and
  // the turn-start snapshot must not still list it (undefined keeps the
  // pre-snapshot fallback). The credited edit is owned by the fix.
  for (const item of followUps) {
    if (item.kind !== "missing-dep" || actionOf.get(item.slug) !== "continue") {
      continue;
    }
    const task = ctx.bySlug.get(item.slug);
    if (
      task &&
      item.dep &&
      !task.deps.includes(item.dep) &&
      snapshotListedDep(ctx, item.slug, item.dep) !== false
    ) {
      credit(item.slug, "dep fix");
      depFixed.add(item.slug);
    }
  }
  const created = ctx.tasks.filter(
    (task) =>
      planCheckProvenance(task.source) === String(ctx.iteration) &&
      !fresh.has(task.slug) &&
      !depRewrites.has(task.slug) &&
      !ctx.before?.has(task.slug) &&
      !ctx.createdLater.has(task.slug),
  );
  return decisionFindings(
    decisionInput(
      ctx,
      "plan-check",
      slugs,
      decisionOf,
      created,
      credits,
      depFixed,
    ),
  );
}

/**
 * Slugs created in a later turn of the same iteration: absent from both
 * this turn's snapshot and the next stored snapshot, so they are not
 * judged against this outcome. Without both snapshots there is no such
 * later-turn evidence.
 */
async function createdAfterTurn(
  recordsDir: string,
  seq: number | undefined,
  before: ReadonlyMap<string, string> | undefined,
  tasks: readonly TaskFile[],
): Promise<Set<string>> {
  if (seq === undefined || before === undefined) return new Set<string>();
  const after = await readNextTurnSnapshot(recordsDir, seq);
  if (after === undefined) return new Set<string>();
  return new Set<string>(
    tasks
      .filter((task) => !before.has(task.slug) && !after.has(task.slug))
      .map((task) => task.slug),
  );
}

/** How the PM turn behind a record read the concern texts it folded. */
function foldTextForm(
  location: { recordsDir: string; goalDir: string },
  process: ProcessConfig,
): (text: string) => string {
  const parent = path.dirname(location.recordsDir);
  // Records kept inside the goal have no separate root to withhold.
  const recordsRoot = parent === location.goalDir ? "" : parent;
  return presentedText({ configs: { process }, paths: { recordsRoot } }, "pm");
}

/**
 * The decision findings for one PM outcome, or none when the outcome carries
 * no routes and its turn stored no snapshot (a derive turn), or its record
 * sits outside a goal tree. The proposal's own record is excluded: it is
 * judged, not evidence. Edit and unchanged checks run when the turn stored
 * its snapshot and are skipped when it is absent; every other decision rule
 * runs on the records and task files now on disk. A routeless proposal with
 * a snapshot is a concern-only turn, judged on the snapshot as at routing.
 */
export async function pmDecisionFindings(
  abs: string,
  outcome: Outcome,
  process: ProcessConfig,
  opts: { iteration?: number; repo?: string; runConfig?: string; seq?: number },
): Promise<string[]> {
  if (opts.iteration === undefined) return [];
  const stallRoutes =
    outcome.stallRoutes && outcome.stallRoutes.length > 0
      ? outcome.stallRoutes
      : undefined;
  const planCheckRoutes =
    outcome.planCheckRoutes && outcome.planCheckRoutes.length > 0
      ? outcome.planCheckRoutes
      : undefined;
  const location = await recordLocation(abs);
  if (!location) return [];
  const tree = await recordGoalTree(abs, location, process);
  // No goal task tree beside the record: no evidence to judge decisions against.
  if (tree.tasks.length === 0) return [];
  // State and spends are judged as of this outcome's turn, not later records.
  const seq = opts.seq;
  const records =
    seq === undefined
      ? tree.records
      : tree.records.filter((record) => record.seq < seq);
  const before =
    seq === undefined
      ? undefined
      : await readTurnSnapshot(location.recordsDir, seq);
  const createdLater = await createdAfterTurn(
    location.recordsDir,
    seq,
    before,
    tree.tasks,
  );
  // No routes and no snapshot: a derive turn, which stores none; nothing to judge.
  if (
    stallRoutes === undefined &&
    planCheckRoutes === undefined &&
    before === undefined
  ) {
    return [];
  }
  const parkAmends = opts.runConfig
    ? (loadRunConfig(opts.runConfig, repoConfigDir(opts.repo)).limits
        .parkAmends ?? DEFAULT_PARK_AMENDS)
    : DEFAULT_PARK_AMENDS;
  const state = derive(tree.tasks, records, process.flows);
  const folds =
    before === undefined
      ? undefined
      : snapshotFoldWrites({
          iteration: opts.iteration,
          state,
          before,
          tasks: tree.tasks.filter((task) => !createdLater.has(task.slug)),
          records,
          taskTypes: process.taskTypes,
          present: foldTextForm(location, process),
        });
  const ctx: DecisionContext = {
    iteration: opts.iteration,
    before,
    createdLater,
    parkAmends,
    state,
    texts: await tree.store.tasks.texts(),
    bySlug: new Map(tree.tasks.map((task) => [task.slug, task])),
    tasks: tree.tasks,
    records,
    used: amendsUsed(records, opts.iteration),
    held: await heldSlugs(tree.store),
    taskTypes: process.taskTypes,
    folded: folds?.folded ?? new Set(),
    foldFindings: folds?.findings ?? [],
  };
  if (stallRoutes) return judgeStallRoutes(ctx, stallRoutes);
  if (planCheckRoutes) return judgePlanCheckRoutes(ctx, planCheckRoutes);
  return judgeConcernOnly(ctx);
}
