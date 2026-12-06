import { runAgentTurn } from "./agent.js";
import { formatCause, makeCause } from "./cause.js";
import type { PlanCheckPack } from "./context-pack.js";
import { formatOpenConcern, openConcerns } from "./context-pack.js";
import { openEpicTask } from "./derive.js";
import { boundaryTarget } from "./flow-context.js";
import { logger } from "../core/logger.js";
import { readHolds } from "./mailbox.js";
import { KERNEL_TURN_STEPS } from "./outcome.js";
import { kernelStepOutcomeSchema } from "./outcome-schemas.js";
import { newFollowUpFindings } from "./plan-check-new-findings.js";
import { formatPlanList, planBullets } from "./plan-file.js";
import {
  existingTasks,
  restoreTurn,
  runPlanCheckPm,
  snapshotTurn,
} from "./pm.js";
import { reportView } from "./report-view.js";
import { scriptMeta } from "./record.js";
import {
  type ArtifactStore,
  type KernelRuntime,
  normalizeSlug,
  type Outcome,
  type PlanCheck,
  type PlanCheckConcern,
  type State,
  type StepRecord,
  type TaskFile,
} from "./types.js";
import type { PlanCheckTurn, PlanCheckRound } from "./plan-check-types.js";
export type { PlanCheckTurn } from "./plan-check-types.js";

/** Agent step of a plan-checker turn; slug-less, so it stays out of the item's turn count. */
export const PLAN_CHECK_STEP = "plancheck";

/**
 * The slugs one plan names as task bullets. Prose mentions and nested bullets
 * (`  - done: …`) name no task, so a follow-up cannot hide behind them.
 */
export function planSlugs(plan: string): Set<string> {
  const slugs = new Set<string>();
  for (const raw of planBullets(plan).keys()) {
    const slug = normalizeSlug(raw);
    if (slug.length > 0) slugs.add(slug);
  }
  return slugs;
}

/**
 * One checker report's findings about its concern entries: each names an open
 * concern once, a `task` names a follow-up the same report carries, and a
 * `resolve` names no slug. Without a record tree the open-id check is skipped.
 */
function concernFindings(
  entries: readonly PlanCheckConcern[],
  followUps: ReadonlySet<string>,
  openConcernIds?: ReadonlySet<string>,
): string[] {
  const findings: string[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    if (seen.has(entry.id)) {
      findings.push(
        `concern ${entry.id} is named twice; one entry per concern`,
      );
    }
    seen.add(entry.id);
    if (openConcernIds && !openConcernIds.has(entry.id)) {
      findings.push(
        `concern id "${entry.id}" is not an open concern; name an id from the brief's concern list`,
      );
    }
    if (entry.action === "resolve") {
      if (entry.slug) {
        findings.push(
          `concern ${entry.id} action resolve takes no slug; drop "${normalizeSlug(entry.slug)}"`,
        );
      }
      continue;
    }
    if (!entry.slug) {
      findings.push(
        `concern ${entry.id} action task needs the slug of a follow-up it relies on`,
      );
    } else if (!followUps.has(normalizeSlug(entry.slug))) {
      findings.push(
        `concern ${entry.id} names slug "${normalizeSlug(entry.slug)}" that no follow-up carries`,
      );
    }
  }
  return findings;
}

/**
 * Findings for a plan-check report whose follow-ups reach outside every active
 * plan: each follow-up's own slug must be a `- <slug> —` bullet in one of them.
 * A `missing-dep` follow-up's dead dependency may be absent from the plans; it
 * is the dep, not the slug acted on. Only a `done` outcome carries a report to
 * check. A concern entry must name an open concern, and a `task` entry must
 * name one of the report's own follow-up slugs. When the caller has no record
 * tree to resolve ids against, the open-id check is skipped like the debt
 * check is; the follow-up and duplicate checks always run. `new` needs no bullet.
 */
export function validatePlanCheck(
  plans: readonly string[],
  outcome: Outcome,
  openConcernIds?: ReadonlySet<string>,
  taken: ReadonlySet<string> = new Set(),
): string[] {
  if (outcome.status !== "done" || !outcome.planCheck) return [];
  const check = outcome.planCheck;
  const named = new Set(plans.flatMap((plan) => [...planSlugs(plan)]));
  const outside = [
    ...new Set(
      check.followUps
        .filter((followUp) => followUp.kind !== "new")
        .map((followUp) => normalizeSlug(followUp.slug))
        .filter((slug) => !named.has(slug)),
    ),
  ];
  const followUps = new Set(
    check.followUps.map((followUp) => normalizeSlug(followUp.slug)),
  );
  return [
    ...outside.map(
      (slug) =>
        `follow-up slug "${slug}" has no "- ${slug} —" bullet in the plan; merged and retired slugs are history`,
    ),
    ...newFollowUpFindings(check.followUps, plans, taken),
    ...concernFindings(check.concerns ?? [], followUps, openConcernIds),
  ];
}

/** Non-terminal task slugs, sorted: the work a boundary still owes the goal. */
export function openWork(state: State): string[] {
  return Object.entries(state.tasks)
    .filter(([, task]) => openEpicTask(task))
    .map(([slug]) => slug)
    .sort();
}

/**
 * Closed plan-check turns since the last architect turn, one architect's scope
 * only: the goal check (no architect) and an epic check count against their own
 * budget, so a per-epic round never spends the goal's.
 */
export function planChecksSinceConsult(
  records: StepRecord[],
  architect?: string,
): StepRecord[] {
  const lastArchitect = records
    .filter(
      (record) =>
        record.actor === "agent" &&
        record.step === "architect" &&
        record.endedAt,
    )
    .sort((a, b) => a.seq - b.seq)
    .at(-1);
  return records
    .filter(
      (record) =>
        record.actor === "agent" &&
        record.step === PLAN_CHECK_STEP &&
        record.architect === architect &&
        record.endedAt &&
        (lastArchitect === undefined || record.seq > lastArchitect.seq),
    )
    .sort((a, b) => a.seq - b.seq);
}

/**
 * Whether a boundary spends a checker round before the architect. The
 * checker runs before every consult with a plan, including when nothing is
 * open: its clean record is the architect's evidence that the plan still
 * holds. A waiting steer is no exception: the checker still runs before the
 * consult that answers it. The scope's own exhausted repeat bound and its
 * last `architect` verdict also skip the check: the consult is their
 * resolver.
 */
export function consultGate(input: {
  /** A plan exists to verify. */
  plan: boolean;
  records: StepRecord[];
  /** `limits.planCheckRounds`: checker turns allowed before one consult. */
  bound: number;
  /** The scope whose budget this gate spends; absent is the goal check. */
  architect?: string;
}): "check" | "consult" {
  if (!input.plan) return "consult";
  const checks = planChecksSinceConsult(input.records, input.architect);
  if (checks.length >= input.bound) return "consult";
  if (checks.at(-1)?.outcome?.planCheck?.verdict === "architect")
    return "consult";
  return "check";
}

/**
 * The last closed record that ran gates, as its `end.yaml` path. A merge
 * record copies the checks it merged from, so only a real run counts. The
 * checker reads this instead of re-running the suite.
 */
export function lastGateRecord(
  records: StepRecord[],
  store: ArtifactStore,
): string | undefined {
  const last = records
    .filter(
      (record) =>
        record.endedAt &&
        record.step !== "merge" &&
        record.checks !== undefined,
    )
    .sort((a, b) => a.seq - b.seq)
    .at(-1);
  return last ? store.records.file(last, "end.yaml") : undefined;
}

/**
 * The checker's brief: every task file with status, then parked slugs with
 * the cause that parked them. The causes let the checker tell a mechanical
 * park from a review rejection or a deterministic red, without opening every
 * record first; each is judged, an execution fault a follow-up and a direction
 * problem the architect.
 */
export function planCheckBrief(
  state: State,
  tasks: TaskFile[],
  epic?: string,
): string {
  const scoped =
    epic === undefined ? tasks : tasks.filter((task) => task.epic === epic);
  const lines = [existingTasks(state, scoped)];
  const parked = reportView({
    state,
    tasks: scoped,
    slugs: scoped.map((task) => task.slug),
  }).groups.allParked.map(
    (task) =>
      `- ${task.slug}: ${task.cause ? formatCause(task.cause) : "no recorded cause"}`,
  );
  if (parked.length > 0) lines.push("", "Parked by cause:", ...parked);
  return lines.join("\n");
}

/** Holds keyed by concern id, empty on read error so a corrupt hold never blocks the check. */
async function heldByConcern(
  store: ArtifactStore,
): Promise<ReadonlyMap<string, readonly string[]>> {
  try {
    const { holds } = await readHolds(store);
    return new Map(
      holds.filter((h) => h.slugs.length > 0).map((h) => [h.steer, h.slugs]),
    );
  } catch (err) {
    logger.warn(
      `[factory] holds unreadable for plan-checker brief: ${(err as Error).message}`,
    );
    return new Map();
  }
}

/** The open concerns the checker judges, carrying any PM hold mark, or `none`. */
function openConcernLines(
  records: readonly StepRecord[],
  tasks: readonly TaskFile[],
  heldBy: ReadonlyMap<string, readonly string[]>,
): string {
  const open = openConcerns(records, tasks);
  return open.length > 0
    ? open
        .map((concern) => formatOpenConcern(concern, heldBy.get(concern.id)))
        .join("\n")
    : "none";
}

/** The template variables of one plan-checker turn. */
function planCheckVars(
  runtime: KernelRuntime,
  opts: { iteration: number; state: State; epic?: string },
  plans: ReturnType<KernelRuntime["store"]["plans"]["existing"]>,
  tasks: Awaited<ReturnType<KernelRuntime["store"]["listTasks"]>>,
  gateRecord: string | undefined,
  records: readonly StepRecord[],
  heldBy: ReadonlyMap<string, readonly string[]>,
): Record<string, string> {
  return {
    iteration: String(opts.iteration),
    intent_path: runtime.store.pathOf({ area: "goal", rel: "intent.md" }),
    plans: formatPlanList(plans),
    checkout: runtime.paths.goalCheckout,
    tasks_dir: runtime.store.tasks.dir,
    existing_tasks: planCheckBrief(opts.state, tasks, opts.epic),
    open_concerns: openConcernLines(records, tasks, heldBy),
    gate_record_path: gateRecord ?? "none recorded",
  };
}

/** Records the checker's reads-only breach after restoring its writes. */
async function recordDiscardedWrites(
  runtime: KernelRuntime,
  opts: { iteration: number; round: number },
  restored: Awaited<ReturnType<typeof restoreTurn>>,
): Promise<void> {
  const touched = [...restored.plans, ...restored.tasks].sort();
  if (touched.length === 0) return;
  await runtime.store.appendRecord(
    scriptMeta(opts.iteration, "plan-check-reconcile", {
      round: opts.round,
    }),
    {
      ok: false,
      cause: makeCause(
        "invalid-outcome",
        `checker writes discarded: ${touched.join(", ")}; the checker is read-only`,
      ),
    },
  );
}

/** The turn result: infra, no verdict, or the checker's verdict. */
function planCheckTurnResult(
  result: Awaited<ReturnType<typeof runAgentTurn>>,
): PlanCheckTurn {
  const stop = result.record.stop;
  if (stop?.kind === "infra") {
    return {
      verdict: "architect",
      evidence: [],
      followUps: [],
      outcome: result.outcome,
      infra: {
        cause: stop.details ? `${stop.cause}: ${stop.details}` : stop.cause,
      },
    };
  }
  const check: PlanCheck | undefined =
    result.outcome?.status === "done" ? result.outcome.planCheck : undefined;
  if (!check) {
    return {
      verdict: "architect",
      evidence: [],
      followUps: [],
      outcome: result.outcome,
    };
  }
  return {
    verdict: check.verdict,
    evidence: check.evidence,
    followUps: check.followUps,
    outcome: result.outcome,
  };
}

/** One epic's plan from a plan list; the goal check reads every plan. */
function scopedPlans(
  plans: ReturnType<KernelRuntime["store"]["plans"]["existing"]>,
  epic: string | undefined,
) {
  if (epic === undefined) return plans;
  return plans.filter(
    (plan) => plan.scope.kind === "epic" && plan.scope.epic === epic,
  );
}

/**
 * One plan-checker turn: a task-tier, read-only check of the plan against
 * the repo at a boundary or dispatch exhaustion. An epic check reads only that
 * epic's plan and tasks and records the epic as its architect; the goal check
 * keeps every plan. Writes outside the outcome are discarded and recorded; a
 * missing verdict, a refusal, or an infra stop reports `architect`, so the
 * checker can only add progress, never block the iteration on its own failure.
 */
export async function runPlanCheck(
  runtime: KernelRuntime,
  opts: { iteration: number; round: number; state: State; epic?: string },
): Promise<PlanCheckTurn> {
  const allPlans = runtime.store.plans.registered();
  const plans = scopedPlans(runtime.store.plans.existing(), opts.epic);
  const texts = (
    await Promise.all(plans.map((plan) => runtime.store.plans.read(plan.scope)))
  ).filter((text): text is string => text !== null);
  const snapshot = await snapshotTurn(runtime, allPlans);
  const tasks = await runtime.store.listTasks();
  const records = await runtime.store.listRecords();
  const heldBy = await heldByConcern(runtime.store);
  const gateRecord = lastGateRecord(records, runtime.store);
  const result = await runAgentTurn(runtime, {
    target: boundaryTarget(runtime, "plancheck"),
    cwd: runtime.paths.goalCheckout,
    meta: {
      iteration: opts.iteration,
      step: PLAN_CHECK_STEP,
      round: opts.round,
      ...(opts.epic ? { architect: opts.epic } : {}),
    },
    vars: planCheckVars(
      runtime,
      opts,
      plans,
      tasks,
      gateRecord,
      records,
      heldBy,
    ),
    expectation: KERNEL_TURN_STEPS[PLAN_CHECK_STEP],
    outcomeSchema: kernelStepOutcomeSchema(PLAN_CHECK_STEP),
    validate: (outcome) =>
      validatePlanCheck(
        texts,
        outcome,
        new Set(openConcerns(records, tasks).map((concern) => concern.id)),
        new Set(Object.keys(opts.state.tasks).concat(tasks.map((t) => t.slug))),
      ),
  });
  await recordDiscardedWrites(
    runtime,
    opts,
    await restoreTurn(runtime, snapshot),
  );
  return planCheckTurnResult(result);
}

/**
 * One checker round and, on `progress`, its follow-up PM turn. The round is
 * shared by the boundary gate and dispatch, so one `planCheckRounds` budget
 * covers both: a round is spent whether the PM continued a slug or left it
 * for the architect. An infra stop, an `architect` verdict and an empty
 * follow-up list stop here; a follow-up PM exit is carried in `status` and
 * `findings`, so the caller can hand its unfixed findings to the next
 * consult. Only continued work resumes dispatch.
 */
export async function runPlanCheckRound(
  runtime: KernelRuntime,
  opts: { iteration: number; round: number; state: State; epic?: string },
): Promise<PlanCheckRound> {
  const turn = await runPlanCheck(runtime, opts);
  if (turn.infra || turn.verdict !== "progress" || turn.followUps.length === 0)
    return { turn, continued: [], status: "checked", findings: [] };
  const followed = await runPlanCheckPm(runtime, {
    iteration: opts.iteration,
    state: opts.state,
    followUps: turn.followUps,
    cwd: runtime.paths.goalCheckout,
    ...(opts.epic ? { scope: { kind: "epic" as const, epic: opts.epic } } : {}),
  });
  return {
    turn,
    continued: followed.continued,
    status: followed.status,
    findings: followed.status === "architect" ? followed.findings : [],
  };
}

/**
 * The latest plan-check turn carrying a report for one architect scope: the
 * goal's own check when `epic` is absent, else that epic's. Newest record
 * wins within the scope. A check that ended on infrastructure carries its
 * reason instead of a report, so the architect reads why the checker did not
 * run.
 */
export function latestPlanCheck(
  records: StepRecord[],
  epic?: string,
): PlanCheckPack | undefined {
  const last = records
    .filter(
      (record) =>
        record.step === PLAN_CHECK_STEP &&
        record.actor === "agent" &&
        record.architect === epic &&
        record.endedAt &&
        (record.outcome?.planCheck !== undefined ||
          record.stop?.kind === "infra"),
    )
    .sort((a, b) => a.seq - b.seq)
    .at(-1);
  if (!last) return undefined;
  const check = last.outcome?.planCheck;
  if (check) {
    return {
      iteration: last.iteration,
      verdict: check.verdict,
      evidence: check.evidence,
    };
  }
  const stop = last.stop;
  if (stop?.kind === "infra") {
    return {
      iteration: last.iteration,
      verdict: "architect",
      evidence: [],
      reason: stop.details ? `${stop.cause}: ${stop.details}` : stop.cause,
    };
  }
  return undefined;
}
