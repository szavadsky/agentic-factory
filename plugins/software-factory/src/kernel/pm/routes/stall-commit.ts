/**
 * One stall rung's settlement writes: a rejected rung expires its holds and
 * records the failure; an accepted rung commits its stall routes (and any
 * steer routes a late steer carried into the same flight) exactly once.
 */
import type { AgentTurnResult } from "../../agent.js";
import { makeCause } from "../../cause.js";
import type { ForwardedConcern } from "../../context-pack/types.js";
import type { OpenDebt } from "../../derive.js";
import type { Steer } from "../../mailbox.js";
import { scriptMeta } from "../../record.js";
import type {
  KernelRuntime,
  Outcome,
  StallRouteEntry,
  State,
  TaskFile,
} from "../../types.js";
import { expireTurnHolds } from "../holds.js";
import { openTaskTexts, refreshBulletRevisions } from "../plan-bullets.js";
import { recordPmRejection } from "../reject.js";
import { introducedFindings } from "../reconcile.js";
import { STALL_ROUTES_STEP } from "../../steps.js";
import type {
  PmScope,
  PmTurnSetup,
  StallResult,
  StallTurnValidation,
} from "../types.js";
import { cancelRoutes } from "../validation.js";
import type { SteerClaim } from "./steer-claim.js";
import { acceptSteerRoutes } from "./steer.js";

/**
 * Records a failed rung; an infra stop still ends the ladder. The rung's
 * concern marks are dropped with it, so a rejected decision holds nothing.
 */
export async function rejectStallRung(
  runtime: KernelRuntime,
  opts: { iteration: number; slugs: string[] },
  round: number,
  reasons: string[],
  setup: PmTurnSetup,
  result: AgentTurnResult,
  concerns: readonly ForwardedConcern[],
  debts: readonly OpenDebt[],
  judgedAtStart: ReadonlySet<string>,
  steerHoldIds: readonly string[],
): Promise<{ exit: StallResult | undefined; failure: string[] }> {
  await expireTurnHolds(
    runtime,
    [
      ...concerns.map((concern) => concern.id),
      ...debts.flatMap((debt) => (debt.id ? [debt.id] : [])),
      ...steerHoldIds,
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
 * any deferred items so they surface on the next turn. Validated steer
 * routes injected mid-flight commit in the same acceptance, after the stall
 * routes; the guard is already accepted, so an infra stop there rolls
 * nothing back.
 */
export async function acceptStallRung(
  runtime: KernelRuntime,
  opts: Parameters<typeof acceptStallRoutes>[1],
  routes: readonly StallRouteEntry[],
  round: number,
  validation: StallTurnValidation,
  setup: PmTurnSetup,
  concerns: readonly ForwardedConcern[],
  debts: readonly OpenDebt[],
  markAccepted: () => void,
  steer?: {
    claim: SteerClaim;
    routes: Outcome["steerRoutes"];
    cwd: string;
    tasks: TaskFile[];
    scope: PmScope;
    onClaim?: (steer: Steer) => void;
  },
): Promise<StallResult> {
  const accepted = await acceptStallRoutes(
    runtime,
    opts,
    routes,
    round,
    validation.folded,
  );
  markAccepted();
  if (
    steer &&
    steer.claim.all().length > 0 &&
    (steer.routes?.length ?? 0) > 0
  ) {
    const byId = steer.claim.byId();
    for (const route of steer.routes ?? []) {
      const routed = byId.get(route.steer);
      if (routed) steer.onClaim?.(routed);
    }
    const run = await acceptSteerRoutes(
      runtime,
      {
        iteration: opts.iteration,
        state: opts.state,
        tasks: steer.tasks,
        steers: steer.claim.all(),
        cwd: steer.cwd,
        scope: steer.scope,
        onClaim: steer.onClaim,
      },
      steer.claim.byId(),
      steer.routes ?? [],
      setup.baseline,
      validation.findings,
      round,
    );
    if (run.status === "infra") {
      throw new Error(
        `steer routes in the concern flight stopped on infrastructure: ${run.stop.cause}${run.stop.details ? `: ${run.stop.details}` : ""}`,
      );
    }
  }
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
export async function recordStallFailure(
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
