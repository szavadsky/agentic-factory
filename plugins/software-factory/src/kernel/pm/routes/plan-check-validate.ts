/** The plan-check rung's checks over the routes and task files a turn left. */

import type { StepEnv } from "../../acceptance/types.js";
import { DEFAULT_PARK_AMENDS } from "../../config.js";
import { planCheckProvenance } from "../../mailbox.js";
import type {
  Outcome,
  PlanCheckFollowUp,
  PlanCheckRouteEntry,
  State,
  TaskFile,
} from "../../types.js";
import { reconcileTurn } from "../reconcile.js";
import { scopeWriteFindings } from "../rules.js";
import type { PmHistory } from "../turn-check-types.js";
import type { PlanSnapshot, PmScope } from "../types.js";
import {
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

export async function validatePlanCheckTurn(
  runtime: StepEnv,
  opts: {
    iteration: number;
    state: State;
    round: number;
    followUps: PlanCheckFollowUp[];
    concernTexts: ReadonlyMap<string, string>;
    scope?: PmScope;
  },
  plansBefore: readonly PlanSnapshot[],
  taskSnapshot: Map<string, string>,
  outcome: Outcome | undefined,
  history: PmHistory,
): Promise<string[]> {
  const { findings, texts, tasks, parseFindings } = await reconcileTurn(
    runtime,
    opts,
    plansBefore,
    taskSnapshot,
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
        history.amendsUsed,
        opts.concernTexts,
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
  runtime: StepEnv,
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
