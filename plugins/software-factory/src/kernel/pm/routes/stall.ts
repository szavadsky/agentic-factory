import { presentedText } from "../../agent/launch-folder-records.js";
import type { AgentTurnResult } from "../../agent.js";
import { deriveConcerns } from "../../concern-dispositions.js";
import type { ForwardedConcern } from "../../context-pack/types.js";
import type { OpenDebt } from "../../derive.js";
import { boundaryTarget } from "../../flow-context.js";
import {
  formatSteers,
  formatSteerTurn,
  readHolds,
  type Steer,
} from "../../mailbox.js";
import type { LiveSteerSessions } from "../../sessions.js";
import { absorbOtherWrites, withPmWriter } from "../../task-writer.js";
import type {
  KernelRuntime,
  State,
  StepRecord,
  TaskFile,
} from "../../types.js";
import {
  concernsToJudge,
  concernTurnBatch,
  debtsToJudge,
  ownedDebts,
  standingMarks,
} from "../holds.js";
import { failureReasons, rungSteps, setupPmTurn } from "../ladder.js";
import { refreshPmClaim, runPmTurn } from "../pm-turn.js";
import { concernsLadderNote, stallLadderNote } from "../prompts.js";
import { openConcernBrief, stallBrief } from "../prompts-briefs.js";
import { readTasks } from "../reconcile.js";
import { stallAttempt } from "../reject.js";
import { GOAL_PM_SCOPE, pmScopeKey, steerScopeOf } from "../scope.js";
import { validatePmTurn } from "../turn-check.js";
import type { StallCheck } from "../turn-check-types.js";
import { storeTurnSnapshot } from "../turn-snapshot.js";
import type {
  PmScope,
  PmTurnMode,
  PmTurnSetup,
  RunningSlugs,
  StallResult,
} from "../types.js";
import {
  acceptStallRung,
  recordStallFailure,
  rejectStallRung,
} from "./stall-commit.js";
import { SteerClaim } from "./steer-claim.js";

async function judgedIds(
  runtime: KernelRuntime,
  records: readonly StepRecord[],
  tasks: readonly TaskFile[],
): Promise<Set<string>> {
  return standingMarks(
    records,
    (await readHolds(runtime.store)).holds,
    tasks,
    runtime.configs.process.flows,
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
  const { holds } = await readHolds(runtime.store);
  const flows = runtime.configs.process.flows;
  return concernsToJudge(
    recs,
    judged ?? standingMarks(recs, holds, taskFiles, flows),
    taskFiles,
    flows,
    holds,
  );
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
  const { holds } = await readHolds(runtime.store);
  return debtsToJudge(
    recs,
    judged ??
      standingMarks(recs, holds, taskFiles, runtime.configs.process.flows),
    taskFiles,
    holds,
  );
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
 * cannot derive. A steer arriving while a rung is live joins this flight's claim through the shared live session when it is routable and this scope owns it: the same outcome carries its validated steer route, committed with the concern/stall routes in the one acceptance, so a steer routed here is validated and answered in this flight and no second PM starts; one the PM leaves unrouted queues for one later turn and never fails the rung. An urgent, boundary or foreign steer is refused by the claim and queues for one later turn; urgent drain therefore never waits on this turn's judgment.
 */
export function runStallPm(
  runtime: KernelRuntime,
  opts: Parameters<typeof runStallLadder>[1],
): Promise<StallResult> {
  return withPmWriter(() => runStallLadder(runtime, opts));
}

async function runStallLadder(
  runtime: KernelRuntime,
  opts: {
    iteration: number;
    state: State;
    slugs: string[];
    cwd: string;
    /** Slugs running right now; a fold into one is rejected (in-flight tasks take no fold). */
    running?: RunningSlugs;
    scope?: PmScope;
    /** The dispatch watch's live session; absent, late steers queue for their own turn. */
    liveSteers?: LiveSteerSessions;
    /** The run's seen set learns a steer injected mid-turn. */
    onClaim?: (steer: Steer) => void;
  },
): Promise<StallResult> {
  const left = [...opts.slugs].sort();
  const setup = await setupPmTurn(runtime, opts);
  const records = await runtime.store.listRecords();
  const seen = await judgedIds(
    runtime,
    records,
    await runtime.store.listTasks(),
  );
  const owned = await ownedDebts(runtime, records);
  const batch = concernTurnBatch(
    await unmarkedConcerns(runtime, records, undefined, seen),
    await unmarkedDebts(runtime, records, undefined, seen),
    owned,
    deriveConcerns(records).concerns,
    opts.state,
  );
  // The brief, the rung check and the folder's self-check share one form.
  const present = presentedText(runtime, "pm");
  const concerns = batch.concerns.map((concern) => ({
    ...concern,
    text: present(concern.text),
  }));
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
  const scope = opts.scope ?? GOAL_PM_SCOPE;
  const ownsByScope = (steer: Steer) =>
    pmScopeKey(steerScopeOf(runtime, steer)) === pmScopeKey(scope);
  // The seen set learns routed steers at acceptance (see acceptStallRung),
  // so an unrouted injected steer stays queued.
  const claim = new SteerClaim([], ownsByScope, runtime.prompts, () =>
    refreshPmClaim(runtime, opts.cwd, scope, claim.all()),
  );
  const attempt = stallAttempt(
    runtime,
    opts,
    setup,
    concerns,
    debts,
    seen,
    guard,
    () => claim.all().map((steer) => steer.id),
  );

  for (const [index, rung] of rungSteps(runtime).entries()) {
    const round = index + 1;
    guard.round = round;
    const target = boundaryTarget(runtime, "pm", rung.alias);
    const { tasks } = await readTasks(runtime);
    // Read again after the turn: a live steer joins the claim while it runs.
    const check = (): StallCheck => ({
      mode: "stall",
      iteration: opts.iteration,
      round,
      state: opts.state,
      plansBefore: setup.plansBefore,
      taskSnapshot: setup.taskSnapshot,
      baselineKeys: setup.baselineKeys,
      slugs: opts.slugs,
      running: opts.running,
      ...(opts.liveSteers
        ? { steerClaim: claim.all(), steerScope: scope }
        : {}),
      concerns,
      debts,
    });
    const result = await attempt(() =>
      runStallRung(runtime, opts, {
        target,
        round,
        mode,
        planList: setup.planList,
        snapshot: setup.snapshot,
        tasks,
        repair:
          round === 1 ? "" : ladderNote(runtime.prompts, rung, target, failure),
        stalls: brief,
        concerns: openConcernBrief(
          concerns,
          debts,
          batch.owned,
          batch.remainder,
        ),
        claim,
        check: check(),
      }),
    );
    await attempt(() =>
      storeTurnSnapshot(runtime, result.record.seq, setup.taskSnapshot),
    );
    absorbOtherWrites(setup.taskSnapshot);
    const settled = await settleStallRung({
      runtime,
      opts,
      round,
      result,
      tasks,
      setup,
      concerns,
      debts,
      seen,
      claim,
      check: check(),
      scope,
      attempt,
      markAccepted: () => {
        guard.accepted = true;
      },
    });
    if ("run" in settled) return settled.run;
    failure = settled.failure;
  }
  await recordStallFailure(runtime, opts.iteration, failure.join("; "));
  return { continued: [], left };
}

/** Runs one rung, attaching the claim's live steers for the turn's duration. */
async function runStallRung(
  runtime: KernelRuntime,
  opts: Parameters<typeof runStallPm>[1],
  rung: {
    target: ReturnType<typeof boundaryTarget>;
    round: number;
    mode: PmTurnMode;
    planList: PmTurnSetup["planList"];
    tasks: TaskFile[];
    repair: string;
    stalls: string;
    concerns: string;
    claim: SteerClaim;
    snapshot: PmTurnSetup["snapshot"];
    check: StallCheck;
  },
): Promise<AgentTurnResult> {
  try {
    const steers = rung.round > 1 ? rung.claim.all() : [];
    return await runPmTurn(runtime, opts, rung.target, {
      round: rung.round,
      check: rung.check,
      running: opts.running,
      mode: rung.mode,
      planList: rung.planList,
      snapshot: rung.snapshot,
      tasks: rung.tasks,
      repair: rung.repair,
      steers: formatSteerTurn(steers),
      steersIndex: formatSteers(steers),
      stalls: rung.stalls,
      planChecks: "none",
      concerns: rung.concerns,
      onLive: (turn) => rung.claim.attach(turn, opts.liveSteers),
    });
  } finally {
    rung.claim.detach();
  }
}

/**
 * Validates one rung's outcome and settles it: an accepted rung returns its
 * result as `run`, otherwise the rung is rejected and its failure detail is
 * returned for the next rung's repair (or the ladder's final record).
 */
async function settleStallRung(args: {
  runtime: KernelRuntime;
  opts: Parameters<typeof runStallPm>[1];
  round: number;
  result: AgentTurnResult;
  tasks: TaskFile[];
  setup: PmTurnSetup;
  concerns: readonly ForwardedConcern[];
  debts: readonly OpenDebt[];
  seen: ReadonlySet<string>;
  claim: SteerClaim;
  check: StallCheck;
  scope: PmScope;
  attempt: ReturnType<typeof stallAttempt>;
  markAccepted: () => void;
}): Promise<{ run: StallResult } | { failure: string[] }> {
  const {
    runtime,
    opts,
    round,
    result,
    tasks,
    setup,
    concerns,
    debts,
    seen,
    claim,
    check,
    scope,
    attempt,
    markAccepted,
  } = args;
  const outcome = result.outcome;
  const { introduced: findings, stall: validation } = await attempt(() =>
    validatePmTurn(runtime, check, outcome),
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
        markAccepted,
        {
          claim,
          routes: outcome.steerRoutes,
          cwd: opts.cwd,
          tasks,
          scope,
          onClaim: opts.onClaim,
        },
      ),
    );
    return { run: accepted };
  }
  const reasons = failureReasons(outcome, findings, result.record);
  const rejected = await attempt(() =>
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
      claim.all().map((steer) => steer.id),
    ),
  );
  if (rejected.exit) return { run: rejected.exit };
  return { failure: rejected.failure };
}
