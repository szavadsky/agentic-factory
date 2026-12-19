import type { AgentTurnResult } from "../../agent.js";
import { makeCause } from "../../cause.js";
import { deriveConcerns } from "../../concern-dispositions.js";
import type { ForwardedConcern } from "../../context-pack/types.js";
import type { OpenDebt } from "../../derive.js";
import { boundaryTarget } from "../../flow-context.js";
import { readHolds } from "../../mailbox.js";
import { scriptMeta } from "../../record.js";
import type {
  KernelRuntime,
  StallRouteEntry,
  State,
  StepRecord,
  TaskFile,
} from "../../types.js";
import {
  concernTurnBatch,
  concernsToJudge,
  debtsToJudge,
  expireTurnHolds,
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
import { introducedFindings, readTasks } from "../reconcile.js";
import { recordPmRejection, stallAttempt } from "../reject.js";
import { STALL_ROUTES_STEP } from "../steps.js";
import { storeTurnSnapshot } from "../turn-snapshot.js";
import type { PmTurnMode, PmTurnSetup, RunningSlugs } from "../types.js";
import { cancelRoutes } from "../validation.js";
import { validateStallTurn } from "./stall-validate.js";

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
 * kernel records, not task writes, so they precede it. A listed concern or
 * debt the turn leaves unjudged does not fail the rung: the validated
 * judgements and routes stand, the item stays open and the next concern turn
 * lists it again; a turn that judges nothing also records the stall failure, so
 * dispatch does not retry the batch until a new raise. Only one batch of
 * unmarked items is listed (blocking first, then oldest, with the remainder
 * count); later turns take the rest. A failed rung's routes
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
    running?: RunningSlugs;
  },
): Promise<StallResult> {
  const left = [...opts.slugs].sort();
  const setup = await setupPmTurn(runtime, opts);
  const seen = await judgedIds(runtime);
  const records = await runtime.store.listRecords();
  const owned = await ownedDebts(runtime, records);
  const batch = concernTurnBatch(
    await unmarkedConcerns(runtime, records, undefined, seen),
    await unmarkedDebts(runtime, records, undefined, seen),
    owned,
    deriveConcerns(records).concerns,
    opts.state,
  );
  const concerns = batch.concerns;
  const debts = batch.debts;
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
  const guard = { accepted: false, round: 1 };
  const attempt = stallAttempt(
    runtime,
    opts,
    setup,
    concerns,
    debts,
    seen,
    guard,
  );

  for (const [index, rung] of rungSteps(runtime).entries()) {
    const round = index + 1;
    guard.round = round;
    const target = boundaryTarget(runtime, "pm", rung.alias);
    const { tasks } = await readTasks(runtime);
    const result = await attempt(() =>
      runPmTurn(runtime, opts, target, {
        round,
        running: opts.running,
        mode,
        planList: setup.planList,
        tasks,
        repair:
          round === 1 ? "" : ladderNote(runtime.prompts, rung, target, failure),
        steers: "none",
        stalls: brief,
        planChecks: "none",
        concerns: openConcernBrief(
          concerns,
          debts,
          batch.owned,
          batch.remainder,
        ),
      }),
    );
    await attempt(() =>
      storeTurnSnapshot(runtime, result.record.seq, setup.taskSnapshot),
    );
    const outcome = result.outcome;
    const validation = await attempt(() =>
      validateStallTurn(
        runtime,
        { ...opts, round },
        setup.plansBefore,
        setup.taskSnapshot,
        outcome,
        concerns,
        debts,
      ),
    );
    const findings = introducedFindings(
      validation.findings,
      setup.baselineKeys,
    );
    if (outcome?.status === "done" && findings.length === 0) {
      const accepted = await attempt(() =>
        acceptStallRung(
          runtime,
          opts,
          outcome.stallRoutes ?? [],
          round,
          validation,
          setup,
          concerns,
          debts,
          () => {
            guard.accepted = true;
          },
        ),
      );
      return accepted;
    }
    const reasons = failureReasons(outcome, findings, result.record);
    const settled = await attempt(() =>
      rejectStallRung(
        runtime,
        opts,
        round,
        reasons,
        setup,
        result,
        concerns,
        debts,
        seen,
      ),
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
  judgedAtStart: ReadonlySet<string>,
): Promise<{ exit: StallResult | undefined; failure: string[] }> {
  await expireTurnHolds(
    runtime,
    [
      ...concerns.map((concern) => concern.id),
      ...debts.flatMap((debt) => (debt.id ? [debt.id] : [])),
    ],
    judgedAtStart,
  );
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
  folded: readonly string[],
): Promise<StallResult> {
  if (opts.slugs.length === 0) {
    // An unrelated fold must not consume a pending plan edit by bumping the
    // revision the baseline reads as a re-derivation.
    await refreshBulletRevisions(
      runtime,
      opts.iteration,
      openTaskTexts(
        await runtime.store.tasks.texts(),
        opts.state,
        runtime.configs.process.taskTypes,
      ),
      [...folded],
    );
    return { continued: [], left: [] };
  }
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
    [
      ...accepted
        .filter((entry) => entry.action === "amend")
        .map((e) => e.slug),
      ...folded.filter(
        (slug) =>
          !accepted.some(
            (entry) => entry.action === "amend" && entry.slug === slug,
          ),
      ),
    ],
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

/**
 * Commits an accepted rung's routes, marks the route accepted, and records
 * any deferred items so they surface on the next turn.
 */
async function acceptStallRung(
  runtime: KernelRuntime,
  opts: Parameters<typeof acceptStallRoutes>[1],
  routes: readonly StallRouteEntry[],
  round: number,
  validation: Awaited<ReturnType<typeof validateStallTurn>>,
  setup: PmTurnSetup,
  concerns: readonly ForwardedConcern[],
  debts: readonly OpenDebt[],
  markAccepted: () => void,
): Promise<StallResult> {
  const accepted = await acceptStallRoutes(
    runtime,
    opts,
    routes,
    round,
    validation.folded,
  );
  markAccepted();
  const deferred = validation.unjudged.filter(
    (item) => introducedFindings([item.message], setup.baselineKeys).length > 0,
  );
  if (deferred.length > 0) {
    await recordDeferredItems(
      runtime,
      opts.iteration,
      round,
      deferred,
      concerns.length + debts.length - deferred.length,
    );
  }
  return accepted;
}

/**
 * Records a deferred finding from a stall turn: the validated acts already
 * stand, so the finding is recorded for the next turn and the audit trail,
 * never by expiring holds or rolling writes back. On a zero-progress turn the
 * stall failure is the existing gate that owns the raise batch until a new
 * raise.
 */
async function recordDeferredItems(
  runtime: KernelRuntime,
  iteration: number,
  round: number,
  deferred: readonly { message: string }[],
  judged: number,
): Promise<void> {
  const detail = deferred.map((item) => item.message).join("; ");
  await runtime.store.appendRecord(
    scriptMeta(iteration, "pm-validate", { round }),
    {
      ok: false,
      cause: makeCause("invalid-outcome", detail),
    },
  );
  if (judged === 0) {
    await recordStallFailure(runtime, iteration, detail, round);
  }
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
