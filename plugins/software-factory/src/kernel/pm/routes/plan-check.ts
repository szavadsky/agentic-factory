import type { AgentTurnResult } from "../../agent.js";
import { makeCause } from "../../cause.js";
import { DEFAULT_PARK_AMENDS } from "../../config.js";
import { boundaryTarget } from "../../flow-context.js";
import { planCheckProvenance } from "../../mailbox.js";
import { classifyTurn, outageStopOf } from "../../outage-retry.js";
import { scriptMeta } from "../../record.js";
import { withPmWriter } from "../../task-writer.js";
import type {
  KernelRuntime,
  Outcome,
  PlanCheckFollowUp,
  PlanCheckRouteEntry,
  State,
  TaskFile,
} from "../../types.js";
import { concernTexts } from "../concern-fold.js";
import { failureReasons, rungSteps, setupPmTurn } from "../ladder.js";
import { openTaskTexts, refreshBulletRevisions } from "../plan-bullets.js";
import { NO_TURN_INPUTS, runPmTurn } from "../pm-turn.js";
import { planCheckPmBrief } from "../prompts-briefs.js";
import { planCheckLadderNote } from "../prompts.js";
import {
  introducedFindings,
  readTasks,
  reconcileTurn,
  unfixedBaseline,
} from "../reconcile.js";
import { recordPmRejection } from "../reject.js";
import { scopeWriteFindings } from "../rules.js";
import { scopeEpic } from "../scope.js";
import { PLAN_CHECK_ROUTES_STEP } from "../steps.js";
import { storeTurnSnapshot } from "../turn-snapshot.js";
import type {
  PlanCheckPmResult,
  PlanSnapshot,
  PmScope,
  PmTurnSetup,
} from "../types.js";
import {
  amendsUsed,
  cancelRoutes,
  decisionFindings,
  heldSlugs,
  planCheckDecisionOf,
} from "../validation.js";
import {
  addCredit,
  depFixFindings,
  depRewriteFindings,
} from "./plan-check-deps.js";
import {
  newFollowUpSlugs,
  newFollowUpWriteFindings,
} from "./plan-check-new.js";

async function validatePlanCheckTurn(
  runtime: KernelRuntime,
  opts: {
    iteration: number;
    state: State;
    round: number;
    followUps: PlanCheckFollowUp[];
    scope?: PmScope;
  },
  plansBefore: readonly PlanSnapshot[],
  taskSnapshot: Map<string, string>,
  outcome: Outcome | undefined,
): Promise<string[]> {
  const { findings, texts, tasks, parseFindings } = await reconcileTurn(
    runtime,
    opts,
    plansBefore,
    taskSnapshot,
  );
  const records = await runtime.store.listRecords();
  const used = amendsUsed(records, opts.iteration);
  const citedTexts = concernTexts(
    records,
    new Set(opts.followUps.flatMap((followUp) => followUp.concerns ?? [])),
  );
  findings.push(
    ...scopeWriteFindings(
      opts.scope ?? { kind: "goal" },
      taskSnapshot,
      texts,
      tasks,
    ),
  );

  const routes = outcome?.planCheckRoutes;
  const slugs = [...new Set(opts.followUps.map((item) => item.slug))].sort();
  const followUpOf = new Map(opts.followUps.map((item) => [item.slug, item]));
  if (!routes) {
    findings.push(
      `plan-check turn lists no planCheckRoutes; route each follow-up (${slugs.join(", ")}) as continue|leave`,
    );
    return [...new Set(findings)];
  }
  const scan = scanPlanCheckRoutes(
    routes,
    slugs,
    texts,
    newFollowUpSlugs(opts.followUps),
  );
  findings.push(...scan.findings);
  if (parseFindings.length === 0) {
    findings.push(
      ...(await planCheckWriteFindings(
        runtime,
        opts,
        taskSnapshot,
        texts,
        tasks,
        followUpOf,
        scan.actionOf,
        used,
        citedTexts,
      )),
    );
  }
  return [...new Set(findings)];
}

/** Each follow-up slug is routed once with a reason and survives the turn. */
function scanPlanCheckRoutes(
  routes: readonly PlanCheckRouteEntry[],
  slugs: readonly string[],
  texts: ReadonlyMap<string, string>,
  fresh: ReadonlySet<string>,
): {
  actionOf: Map<string, PlanCheckRouteEntry["action"]>;
  findings: string[];
} {
  const claimed = new Set(slugs);
  const seen = new Set<string>();
  const actionOf = new Map<string, PlanCheckRouteEntry["action"]>();
  const findings: string[] = [];
  for (const entry of routes) {
    if (seen.has(entry.slug)) {
      findings.push(
        `slug "${entry.slug}" is routed twice; route each follow-up once`,
      );
      continue;
    }
    seen.add(entry.slug);
    actionOf.set(entry.slug, entry.action);
    if (!claimed.has(entry.slug)) {
      findings.push(
        `slug "${entry.slug}" is not in this plan-check; route only ${slugs.join(", ")}`,
      );
    }
    if (!entry.reason.trim()) {
      findings.push(
        `slug "${entry.slug}" needs a reason; say why it continues or stays for the architect`,
      );
    }
  }
  for (const slug of slugs) {
    if (!seen.has(slug)) {
      findings.push(
        `slug "${slug}" has no route; route each follow-up as continue|leave`,
      );
    }
    if (!fresh.has(slug) && !texts.has(slug)) {
      findings.push(
        `follow-up task "${slug}" was deleted; the follow-up set must survive the turn`,
      );
    }
  }
  return { actionOf, findings };
}

/** Provenance and decision checks over the task files the turn wrote. */
async function planCheckWriteFindings(
  runtime: KernelRuntime,
  opts: { iteration: number; state: State; followUps: PlanCheckFollowUp[] },
  taskSnapshot: Map<string, string>,
  texts: Map<string, string>,
  tasks: readonly TaskFile[],
  followUpOf: ReadonlyMap<string, PlanCheckFollowUp>,
  actionOf: ReadonlyMap<string, PlanCheckRouteEntry["action"]>,
  used: ReadonlyMap<string, number>,
  citedTexts: ReadonlyMap<string, string>,
): Promise<string[]> {
  const bySlug = new Map(tasks.map((task) => [task.slug, task]));
  const depFix = depFixFindings(runtime, opts, taskSnapshot, texts, followUpOf);
  const decisionOf = planCheckDecisionOf(opts.followUps, actionOf);
  const fresh = newFollowUpSlugs(opts.followUps);
  const created = [...texts.keys()].filter(
    (slug) => !taskSnapshot.has(slug) && !fresh.has(slug),
  );
  const createdNew = new Map(
    tasks
      .filter((task) => fresh.has(task.slug) && !taskSnapshot.has(task.slug))
      .map((task) => [task.slug, task]),
  );
  const credits = new Map<string, string[]>();
  for (const slug of depFix.depFixed) addCredit(credits, slug, "dep fix");
  const rewrite = depRewriteFindings(
    created,
    opts.followUps,
    actionOf,
    credits,
  );
  return [
    ...depFix.findings,
    ...rewrite.findings,
    ...newFollowUpWriteFindings(
      opts.followUps,
      actionOf,
      createdNew,
      citedTexts,
    ),
    ...planCheckProvenanceFindings(
      [...created, ...createdNew.keys()],
      bySlug,
      opts.iteration,
    ),
    ...decisionFindings({
      turn: "plan-check",
      slugs: [
        ...new Set(
          opts.followUps
            .filter((item) => item.kind !== "new")
            .map((item) => item.slug),
        ),
      ].sort(),
      decisionOf,
      state: opts.state,
      before: taskSnapshot,
      texts,
      bySlug,
      taskTypes: runtime.configs.process.taskTypes,
      created: created
        .filter((slug) => !rewrite.depRewrites.has(slug))
        .map((slug) => bySlug.get(slug))
        .filter((task): task is TaskFile => task !== undefined),
      credits,
      fixed: depFix.depFixed,
      amendsUsed: used,
      parkAmends: runtime.limits.parkAmends ?? DEFAULT_PARK_AMENDS,
      held: await heldSlugs(runtime.store),
    }),
  ];
}

function planCheckProvenanceFindings(
  created: readonly string[],
  bySlug: ReadonlyMap<string, TaskFile>,
  iteration: number,
): string[] {
  const findings: string[] = [];
  for (const slug of created) {
    const task = bySlug.get(slug);
    if (!task) continue;
    if (planCheckProvenance(task.source) !== String(iteration)) {
      findings.push(
        `new task "${slug}" has no provenance plan-check: ${iteration}; a plan-check turn creates follow-ups only with source plan-check: ${iteration}`,
      );
    }
  }
  return findings;
}

/**
 * PM ladder for a plan-checker's follow-ups at dispatch exhaustion. Each
 * follow-up slug gets one route; `continue` carries out the checker's kind:
 * an `amend` rewrites the parked file and bumps its revision, so dispatch
 * resumes the slug on its kept branch; a `cancel` becomes a kernel cancel
 * record; a `replace` writes one task under a new slug with `base:` naming the
 * parked one (a fresh task when the kept branch conflicts with the head); a
 * `split` writes one per separable outcome, each with `base:` and its own
 * done-when; `missing-dep` drops the dead dep or rewrites it as a task; an
 * `unmerged` park continues as a task. `leave` keeps the slug for the
 * architect with a reason. The record uses the PM step, so it stays out of the
 * item's turn count and prices into the iteration's spend like every other PM
 * turn. The round's caller decides the pack: none at a boundary, the written
 * pack mid-iteration.
 *
 * Accepted routes commit to a `plan-check-routes` script record after their
 * cancels; a failed rung's routes die with its rollback. A turn that exhausts
 * the ladder or stops on infra propagates the outage; dispatch resumes.
 *
 * The untouched graph is validated once before rung 1: a rung fails only on
 * findings its turn introduced, because a pre-existing finding is not the PM's
 * to derive away. A turn that introduces none while the baseline still stands
 * is kept — its valid routes and cancels apply — and the ladder ends
 * `architect` with the baseline findings for the next consult.
 */
export function runPlanCheckPm(
  runtime: KernelRuntime,
  opts: Parameters<typeof runPlanCheckLadder>[1],
): Promise<PlanCheckPmResult> {
  return withPmWriter(() => runPlanCheckLadder(runtime, opts));
}

async function runPlanCheckLadder(
  runtime: KernelRuntime,
  opts: {
    iteration: number;
    state: State;
    followUps: PlanCheckFollowUp[];
    cwd: string;
    packPath?: string;
    scope?: PmScope;
  },
): Promise<PlanCheckPmResult> {
  const slugs = [...new Set(opts.followUps.map((item) => item.slug))].sort();
  const left = [...slugs];
  const setup = await setupPmTurn(runtime, opts);
  const brief = await planCheckPmBrief(runtime, opts);
  const turnOpts = { ...opts, packPath: opts.packPath ?? "" };
  let failure: string[] = [];

  for (const [index, rung] of rungSteps(runtime).entries()) {
    const round = index + 1;
    const target = boundaryTarget(runtime, "pm", rung.alias);
    const { tasks } = await readTasks(runtime);
    const result = await runPmTurn(runtime, turnOpts, target, {
      round,
      mode: "plan-check",
      planList: setup.planList,
      tasks,
      snapshot: setup.snapshot,
      repair:
        round === 1
          ? ""
          : planCheckLadderNote(runtime.prompts, rung, target, failure),
      ...NO_TURN_INPUTS,
      planChecks: brief,
    });
    await storeTurnSnapshot(runtime, result.record.seq, setup.taskSnapshot);
    const outcome = result.outcome;
    const findings = await validatePlanCheckTurn(
      runtime,
      { ...opts, round },
      setup.plansBefore,
      setup.taskSnapshot,
      outcome,
    );
    const introduced = introducedFindings(findings, setup.baselineKeys);
    if (outcome?.status === "done" && introduced.length === 0) {
      return acceptPlanCheckRoutes(
        runtime,
        opts,
        outcome.planCheckRoutes ?? [],
        setup.baseline,
        findings,
        round,
      );
    }
    const reasons = failureReasons(outcome, introduced, result.record);
    const settled = await rejectPlanCheckRung(
      runtime,
      opts,
      round,
      reasons,
      setup,
      result,
    );
    if (settled.exit) return settled.exit;
    failure = settled.failure;
  }
  await recordPlanCheckFailure(runtime, opts.iteration, failure.join("; "));
  return { status: "exhausted", continued: [], left };
}

/** Records a failed rung; an infra stop still ends the ladder. */
async function rejectPlanCheckRung(
  runtime: KernelRuntime,
  opts: {
    iteration: number;
    followUps: PlanCheckFollowUp[];
    scope?: PmScope;
  },
  round: number,
  reasons: string[],
  setup: PmTurnSetup,
  result: AgentTurnResult,
): Promise<{ exit: PlanCheckPmResult | undefined; failure: string[] }> {
  const detail = await recordPmRejection(
    runtime,
    opts.iteration,
    round,
    reasons,
    setup.snapshot,
    scopeEpic(opts.scope ?? { kind: "goal" }),
  );
  const failure = detail;
  const stop = outageStopOf(classifyTurn(result));
  if (!stop) return { exit: undefined, failure };
  await recordPlanCheckFailure(
    runtime,
    opts.iteration,
    failure.join("; "),
    round,
  );
  const left = [...new Set(opts.followUps.map((item) => item.slug))].sort();
  return { exit: { status: "infra", stop, continued: [], left }, failure };
}

/** Commits the accepted routes and returns what dispatch resumes or leaves. */
async function acceptPlanCheckRoutes(
  runtime: KernelRuntime,
  opts: { iteration: number; state: State; followUps: PlanCheckFollowUp[] },
  routes: readonly PlanCheckRouteEntry[],
  baseline: string[],
  findings: string[],
  round: number,
): Promise<PlanCheckPmResult> {
  const accepted = [...routes].sort((a, b) => a.slug.localeCompare(b.slug));
  const kindOf = new Map(opts.followUps.map((item) => [item.slug, item.kind]));
  await cancelRoutes(
    runtime,
    opts.iteration,
    opts.state,
    accepted
      .filter(
        (entry) =>
          entry.action === "continue" && kindOf.get(entry.slug) === "cancel",
      )
      .map((entry) => ({ slug: entry.slug, cause: entry.reason })),
  );
  const continued = accepted
    .filter(
      (entry) =>
        entry.action === "continue" && kindOf.get(entry.slug) !== "cancel",
    )
    .map((entry) => entry.slug);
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
    continued.filter((slug) => kindOf.get(slug) === "amend"),
  );
  const remaining = unfixedBaseline(baseline, findings);
  // The boundary reads routes from this record only, never from the agent
  // rung outcomes: a failed rung's routes die with its rollback. When the
  // ladder exits architect, the record also carries the ladder's unfixed
  // baseline findings.
  await runtime.store.appendRecord(
    scriptMeta(opts.iteration, PLAN_CHECK_ROUTES_STEP, { round }),
    {
      ok: true,
      ...(remaining.length > 0 ? { planCheckFindings: remaining } : {}),
      outcome: {
        status: "done",
        summary: `plan-check routes: ${accepted.map((entry) => `${entry.slug}=${entry.action}`).join(", ")}`,
        concerns: [],
        forward: [],
        planCheckRoutes: accepted,
      },
    },
  );
  const left = accepted
    .filter((entry) => entry.action === "leave")
    .map((entry) => entry.slug);
  return remaining.length > 0
    ? {
        status: "architect",
        continued,
        left,
        findings: remaining,
      }
    : { status: "routed", continued, left };
}

/** Records a rung or ladder failure under the plan-check-routes step. */
async function recordPlanCheckFailure(
  runtime: KernelRuntime,
  iteration: number,
  failure: string,
  round?: number,
): Promise<void> {
  await runtime.store.appendRecord(
    scriptMeta(
      iteration,
      PLAN_CHECK_ROUTES_STEP,
      round === undefined ? {} : { round },
    ),
    {
      ok: false,
      cause: makeCause(
        "invalid-outcome",
        failure || "plan-check PM ladder exhausted",
      ),
    },
  );
}
