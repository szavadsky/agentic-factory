import type { AgentTurnResult } from "../../agent.js";
import { makeCause } from "../../cause.js";
import { DEFAULT_PARK_AMENDS } from "../../config.js";
import type { ForwardedConcern } from "../../context-pack/types.js";
import { knownDebtIds, type OpenDebt } from "../../derive.js";
import { boundaryTarget } from "../../flow-context.js";
import { readHolds, stallProvenance } from "../../mailbox.js";
import { scriptMeta } from "../../record.js";
import type {
  KernelRuntime,
  Outcome,
  StallDecision,
  StallRouteEntry,
  State,
  StepRecord,
  TaskFile,
} from "../../types.js";
import {
  concernHoldProblem,
  concernsToJudge,
  debtsToJudge,
  expireTurnHolds,
  holdPresent,
  ownedDebts,
} from "../holds.js";
import {
  failureReasons,
  rungSteps,
  runPmTurn,
  setupPmTurn,
} from "../ladder.js";
import { openTaskTexts, refreshBulletRevisions } from "../plan-bullets.js";
import {
  concernsLadderNote,
  openConcernBrief,
  stallBrief,
  stallLadderNote,
} from "../prompts.js";
import { introducedFindings, readTasks, reconcileTurn } from "../reconcile.js";
import { recordPmRejection } from "../reject.js";
import { STALL_ROUTES_STEP } from "../steps.js";
import { storeTurnSnapshot } from "../turn-snapshot.js";
import type { PlanSnapshot, PmTurnMode, PmTurnSetup } from "../types.js";
import {
  amendsUsed,
  cancelRoutes,
  decisionFindings,
  heldSlugs,
} from "../validation.js";
import { concernWrites } from "./concern-funnel.js";
import type { ConcernWrites } from "./concern-funnel-types.js";

async function judgedIds(runtime: KernelRuntime): Promise<Set<string>> {
  return new Set(
    (await readHolds(runtime.store)).holds.map((hold) => hold.steer),
  );
}

/** The open concerns no concern turn has marked yet, read once before the ladder. */
export async function unmarkedConcerns(
  runtime: KernelRuntime,
  records?: readonly StepRecord[],
  tasks?: readonly TaskFile[],
  judged?: ReadonlySet<string>,
): Promise<ForwardedConcern[]> {
  const recs = records ?? (await runtime.store.listRecords());
  const taskFiles = tasks ?? (await runtime.store.listTasks());
  return concernsToJudge(recs, judged ?? (await judgedIds(runtime)), taskFiles);
}

/** The open debts no concern turn has judged yet, read once before the ladder. */
export async function unmarkedDebts(
  runtime: KernelRuntime,
  records?: readonly StepRecord[],
  tasks?: readonly TaskFile[],
  judged?: ReadonlySet<string>,
): Promise<OpenDebt[]> {
  const recs = records ?? (await runtime.store.listRecords());
  const taskFiles = tasks ?? (await runtime.store.listTasks());
  return debtsToJudge(recs, judged ?? (await judgedIds(runtime)), taskFiles);
}

/**
 * Which parked slugs a stall turn resumed (amend, replace, split); a leave
 * stays parked with its reason and a cancel spends the slug.
 */
interface StallResult {
  continued: string[];
  left: string[];
}

async function validateStallTurn(
  runtime: KernelRuntime,
  opts: {
    iteration: number;
    state: State;
    round: number;
    slugs: string[];
    running?: ReadonlySet<string>;
  },
  plansBefore: readonly PlanSnapshot[],
  taskSnapshot: Map<string, string>,
  outcome: Outcome | undefined,
  concerns: readonly ForwardedConcern[],
  debts: readonly OpenDebt[],
): Promise<string[]> {
  const { findings, texts, tasks, parseFindings } = await reconcileTurn(
    runtime,
    opts,
    plansBefore,
    taskSnapshot,
  );
  const cited = new Set(tasks.flatMap((task) => task.concerns ?? []));
  for (const concern of concerns) {
    const problem = await concernHoldProblem(runtime, concern, tasks, cited);
    if (problem) findings.push(problem);
  }
  const closedDebts = new Set(
    (outcome?.debtClosed ?? []).map((entry) => entry.id),
  );
  for (const debt of debts) {
    if (!debt.id || cited.has(debt.id) || closedDebts.has(debt.id)) continue;
    if (await holdPresent(runtime, debt.id)) continue;
    findings.push(
      `debt ${debt.id} is left unjudged; cite it in a task's \`concerns:\`, close it with \`debtClosed\`, or leave it with an empty \`${debt.id}.yaml\``,
    );
  }
  const records = await runtime.store.listRecords();
  const used = amendsUsed(records, opts.iteration);
  const writes = concernWrites({
    iteration: opts.iteration,
    state: opts.state,
    before: taskSnapshot,
    tasks,
    running: opts.running,
    keys: new Set([
      ...concerns.map((concern) => concern.id),
      ...knownDebtIds(records),
    ]),
    texts: new Map(concerns.map((concern) => [concern.id, concern.text])),
    taskTypes: runtime.configs.process.taskTypes,
  });
  findings.push(...writes.findings);

  const routes = outcome?.stallRoutes;
  if (!routes && opts.slugs.length > 0) {
    findings.push(
      `stall turn lists no stallRoutes; route each parked slug (${opts.slugs.join(", ")}) as amend|cancel|replace|split|leave`,
    );
    return [...new Set(findings)];
  }
  const scan = scanStallRoutes(routes ?? [], opts.slugs, texts);
  findings.push(...scan.findings);
  if (parseFindings.length === 0) {
    findings.push(
      ...(await stallDecisionFindings(
        runtime,
        opts,
        taskSnapshot,
        texts,
        tasks,
        scan.actionOf,
        used,
        writes,
      )),
    );
  }
  return [...new Set(findings)];
}

/** Each parked slug is routed once, with a reason, and survives the turn. */
function scanStallRoutes(
  routes: readonly StallRouteEntry[],
  slugs: readonly string[],
  texts: ReadonlyMap<string, string>,
): { actionOf: Map<string, StallDecision>; findings: string[] } {
  const claimed = new Set(slugs);
  const seen = new Set<string>();
  const actionOf = new Map<string, StallDecision>();
  const findings: string[] = [];
  for (const entry of routes) {
    if (seen.has(entry.slug)) {
      findings.push(
        `slug "${entry.slug}" is routed twice; route each parked slug once`,
      );
      continue;
    }
    seen.add(entry.slug);
    actionOf.set(entry.slug, entry.action);
    if (!claimed.has(entry.slug)) {
      findings.push(
        slugs.length > 0
          ? `slug "${entry.slug}" is not in this stall; route only ${slugs.join(", ")}`
          : `slug "${entry.slug}" is not in this stall; there are no parked slugs to route`,
      );
    }
    if (!entry.reason.trim()) {
      findings.push(
        `slug "${entry.slug}" needs a reason; say what happens to the parked work`,
      );
    }
  }
  for (const slug of slugs) {
    if (!seen.has(slug)) {
      findings.push(
        `slug "${slug}" has no route; route each parked slug as amend|cancel|replace|split|leave`,
      );
    }
    if (!texts.has(slug)) {
      findings.push(
        `parked task "${slug}" was deleted; the stall set must survive the turn`,
      );
    }
  }
  return { actionOf, findings };
}

/** Provenance and decision checks over the task files the turn wrote. */
async function stallDecisionFindings(
  runtime: KernelRuntime,
  opts: { iteration: number; state: State; slugs: string[] },
  taskSnapshot: Map<string, string>,
  texts: Map<string, string>,
  tasks: readonly TaskFile[],
  actionOf: ReadonlyMap<string, StallDecision>,
  used: ReadonlyMap<string, number>,
  writes: ConcernWrites,
): Promise<string[]> {
  const bySlug = new Map(tasks.map((task) => [task.slug, task]));
  const created = [...texts.keys()]
    .filter((slug) => !taskSnapshot.has(slug))
    .filter((slug) => !writes.filed.has(slug));
  const findings = stallProvenanceFindings(created, bySlug, opts.iteration);
  findings.push(
    ...decisionFindings({
      turn: "stall",
      slugs: opts.slugs,
      decisionOf: actionOf,
      state: opts.state,
      before: taskSnapshot,
      texts,
      bySlug,
      taskTypes: runtime.configs.process.taskTypes,
      created: created
        .map((slug) => bySlug.get(slug))
        .filter((task): task is TaskFile => task !== undefined),
      credits: new Map(),
      fixed: writes.folded,
      amendsUsed: used,
      parkAmends: runtime.limits.parkAmends ?? DEFAULT_PARK_AMENDS,
      held: await heldSlugs(runtime.store),
    }),
  );
  return findings;
}

function stallProvenanceFindings(
  created: readonly string[],
  bySlug: ReadonlyMap<string, TaskFile>,
  iteration: number,
): string[] {
  const findings: string[] = [];
  for (const slug of created) {
    const task = bySlug.get(slug);
    if (!task) continue;
    if (stallProvenance(task.source) !== String(iteration)) {
      findings.push(
        `new task "${slug}" has no provenance stall: ${iteration}; a stall turn creates tasks only with source stall: ${iteration}`,
      );
    }
  }
  return findings;
}

/**
 * PM ladder for the parks dispatch leaves undecided mid-iteration, whether
 * or not that wave merged anything. Each park gets one route: `amend`
 * rewrites its own file and bumps its revision, so dispatch resumes the slug
 * on its kept branch (bounded per slug and iteration by `limits.parkAmends`);
 * `replace` writes one task under a new slug with `base:` naming the parked
 * one (a fresh task when the kept branch conflicts with the head); `split`
 * writes one per separable outcome, each with `base:` and its own done-when;
 * `cancel` spends the slug; `leave` keeps it parked with a reason the next
 * boundary sees. Amend, replace and split resume dispatch in the same
 * iteration. The record uses the PM
 * step, so it stays out of the item's turn count and prices into the
 * iteration's spend like every other PM turn.
 *
 * Accepted routes commit to a `stall-routes` script record; the cancels are
 * kernel records, not task writes, so they precede it. A failed rung's routes
 * die with its rollback. A turn that exhausts the ladder or stops on infra
 * falls back to the boundary as today: the writes are rolled back, the
 * attempt is recorded so dispatch does not retry it, and the stall still
 * reaches the architect. Findings the graph already raised before the first
 * rung do not fail a rung: deciding a park is independent of a plan the PM
 * cannot derive.
 */
export async function runStallPm(
  runtime: KernelRuntime,
  opts: {
    iteration: number;
    state: State;
    slugs: string[];
    cwd: string;
    /** Slugs running right now; a fold into one is rejected (in-flight tasks take no fold). */
    running?: ReadonlySet<string>;
  },
): Promise<StallResult> {
  const left = [...opts.slugs].sort();
  const setup = await setupPmTurn(runtime, opts);
  const seen = await judgedIds(runtime);
  const concerns = await unmarkedConcerns(runtime, undefined, undefined, seen);
  const debts = await unmarkedDebts(runtime, undefined, undefined, seen);
  const owned = await ownedDebts(runtime);
  const brief =
    opts.slugs.length > 0 ? await stallBrief(runtime, opts) : "none";
  /**
   * A stall turn with parks and open concerns renders both sections;
   * without parks it is a concerns turn.
   */
  const mode: PmTurnMode =
    opts.slugs.length === 0
      ? "concerns"
      : concerns.length === 0 && debts.length === 0 && owned.length === 0
        ? "stall"
        : "stall-concerns";
  const ladderNote =
    opts.slugs.length > 0 ? stallLadderNote : concernsLadderNote;
  let failure: string[] = [];

  for (const [index, rung] of rungSteps(runtime).entries()) {
    const round = index + 1;
    const target = boundaryTarget(runtime, "pm", rung.alias);
    const { tasks } = await readTasks(runtime);
    const result = await runPmTurn(runtime, opts, target, {
      round,
      mode,
      planList: setup.planList,
      tasks,
      repair:
        round === 1 ? "" : ladderNote(runtime.prompts, rung, target, failure),
      steers: "none",
      stalls: brief,
      planChecks: "none",
      concerns: openConcernBrief(concerns, debts, owned),
    });
    await storeTurnSnapshot(runtime, result.record.seq, setup.taskSnapshot);
    const outcome = result.outcome;
    const findings = introducedFindings(
      await validateStallTurn(
        runtime,
        { ...opts, round },
        setup.plansBefore,
        setup.taskSnapshot,
        outcome,
        concerns,
        debts,
      ),
      setup.baselineKeys,
    );
    if (outcome?.status === "done" && findings.length === 0) {
      return acceptStallRoutes(runtime, opts, outcome.stallRoutes ?? [], round);
    }
    const reasons = failureReasons(outcome, findings, result.record);
    const settled = await rejectStallRung(
      runtime,
      opts,
      round,
      reasons,
      setup,
      result,
      concerns,
      debts,
    );
    if (settled.exit) return settled.exit;
    failure = settled.failure;
  }
  await recordStallFailure(runtime, opts.iteration, failure.join("; "));
  return { continued: [], left };
}

/**
 * Records a failed rung; an infra stop still ends the ladder. The rung's
 * concern marks are dropped with it, so a rejected decision holds nothing.
 */
async function rejectStallRung(
  runtime: KernelRuntime,
  opts: { iteration: number; slugs: string[] },
  round: number,
  reasons: string[],
  setup: PmTurnSetup,
  result: AgentTurnResult,
  concerns: readonly ForwardedConcern[],
  debts: readonly OpenDebt[],
): Promise<{ exit: StallResult | undefined; failure: string[] }> {
  await expireTurnHolds(runtime, [
    ...concerns.map((concern) => concern.id),
    ...debts.flatMap((debt) => (debt.id ? [debt.id] : [])),
  ]);
  const failure = await recordPmRejection(
    runtime,
    opts.iteration,
    round,
    reasons,
    setup.snapshot,
  );
  if (result.record.stop?.kind !== "infra") {
    return { exit: undefined, failure };
  }
  await recordStallFailure(runtime, opts.iteration, failure.join("; "), round);
  return { exit: { continued: [], left: [...opts.slugs].sort() }, failure };
}

/** Commits the accepted routes and returns what dispatch resumes or leaves. */
async function acceptStallRoutes(
  runtime: KernelRuntime,
  opts: { iteration: number; state: State; slugs: string[] },
  routes: readonly StallRouteEntry[],
  round: number,
): Promise<StallResult> {
  if (opts.slugs.length === 0) return { continued: [], left: [] };
  const accepted = [...routes].sort((a, b) => a.slug.localeCompare(b.slug));
  // A cancelled park is spent by a kernel record, not a task write.
  await cancelRoutes(
    runtime,
    opts.iteration,
    opts.state,
    accepted
      .filter((entry) => entry.action === "cancel")
      .map((entry) => ({ slug: entry.slug, cause: entry.reason })),
  );
  // An amend bumped its file's revision; the bullet baseline follows it, so a
  // later bullet edit still reads as stale rather than as this amend.
  await refreshBulletRevisions(
    runtime,
    opts.iteration,
    openTaskTexts(
      await runtime.store.tasks.texts(),
      opts.state,
      runtime.configs.process.taskTypes,
    ),
    accepted.filter((entry) => entry.action === "amend").map((e) => e.slug),
  );
  // The boundary reads routes from this record only, never from the agent
  // rung outcomes: a failed rung's routes die with its rollback.
  await runtime.store.appendRecord(
    scriptMeta(opts.iteration, STALL_ROUTES_STEP, { round }),
    {
      ok: true,
      outcome: {
        status: "done",
        summary: `stall routes: ${accepted.map((entry) => `${entry.slug}=${entry.action}`).join(", ")}`,
        concerns: [],
        forward: [],
        stallRoutes: accepted,
      },
    },
  );
  return {
    continued: accepted
      .filter(
        (entry) =>
          entry.action === "amend" ||
          entry.action === "replace" ||
          entry.action === "split",
      )
      .map((entry) => entry.slug),
    left: accepted
      .filter((entry) => entry.action === "leave" || entry.action === "cancel")
      .map((entry) => entry.slug),
  };
}

/** Records a rung or ladder failure under the stall-routes step. */
async function recordStallFailure(
  runtime: KernelRuntime,
  iteration: number,
  failure: string,
  round?: number,
): Promise<void> {
  await runtime.store.appendRecord(
    scriptMeta(
      iteration,
      STALL_ROUTES_STEP,
      round === undefined ? {} : { round },
    ),
    {
      ok: false,
      cause: makeCause(
        "invalid-outcome",
        failure || "stall PM ladder exhausted",
      ),
    },
  );
}
