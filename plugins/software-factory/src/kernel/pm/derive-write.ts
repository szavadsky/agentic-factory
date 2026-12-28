/**
 * The derive rung's write check: the graph findings after one rung, plus the
 * scope's own task-write check and the proof that the turn persisted the
 * writes the plan delta required. A rung whose required derive writes are
 * missing or stale is rejected and rolled back like any introduced finding;
 * the baseline is stored only on acceptance.
 */
import type { StepEnv } from "../acceptance/types.js";
import { planCancellations } from "../plan-file.js";
import { absorbOtherWrites } from "../task-writer.js";
import type { State } from "../types.js";
import {
  advanceDepsOnlyBaselines,
  bulletEditFindings,
  bulletEdits,
  currentBullets,
  milestoneEdits,
  planDiffIgnoredSlugs,
} from "./plan-bullet-edits.js";
import { editKeepMap, openTaskTexts } from "./plan-bullets.js";
import type { BulletBaseline } from "./plan-sessions-types.js";
import type { PlanText } from "./plan-bullets-types.js";
import { graphFindingsWithSlugs, introducedFindings } from "./reconcile.js";
import { onlyDepsChanged } from "./routes/plan-check-deps.js";
import { scopeWriteFindings } from "./rules.js";
import type { PmTurnSetup } from "./types.js";

/**
 * Slugs present before and after whose only change is their dependency list.
 * The rung findings check and the accepted baseline store both consume this
 * one set, so a deps-only preservation and the stored baseline cannot drift.
 */
export function depsOnlySlugs(
  runtime: StepEnv,
  before: ReadonlyMap<string, string>,
  texts: ReadonlyMap<string, string>,
): Set<string> {
  const depsOnly = new Set<string>();
  for (const slug of before.keys()) {
    const prior = before.get(slug);
    const after = texts.get(slug);
    if (
      prior !== undefined &&
      after !== undefined &&
      onlyDepsChanged(prior, after, slug, runtime.configs.process.taskTypes)
    ) {
      depsOnly.add(slug);
    }
  }
  return depsOnly;
}

export async function deriveRungCheck(
  runtime: StepEnv,
  opts: { iteration: number; state: State },
  setup: Pick<
    PmTurnSetup,
    "taskSnapshot" | "plansBefore" | "scope" | "scopePlans" | "bulletBaseline"
  >,
  round: number,
  baselineKeys: ReadonlySet<string>,
): Promise<{
  findings: string[];
  introduced: string[];
  findingSlugs: Map<string, string[]>;
  texts: Map<string, string>;
  tasks: Awaited<ReturnType<typeof graphFindingsWithSlugs>>["tasks"];
}> {
  absorbOtherWrites(setup.taskSnapshot);
  const graph = await graphFindingsWithSlugs(
    runtime,
    { iteration: opts.iteration, state: opts.state, round },
    setup.plansBefore,
    setup.taskSnapshot,
  );
  const { texts, tasks, findingSlugs } = graph;
  const depsOnly = depsOnlySlugs(runtime, setup.taskSnapshot, texts);
  const findings = [
    ...graph.findings,
    ...scopeWriteFindings(setup.scope, setup.taskSnapshot, texts, tasks),
    ...(await deriveWriteFindings(runtime, {
      state: opts.state,
      plans: setup.scopePlans
        .filter((before) => before.exists)
        .map((before) => ({ rel: before.plan.rel, text: before.text })),
      baseline: setup.bulletBaseline,
      depsOnly,
    })),
  ];
  return {
    findings,
    introduced: introducedFindings(findings, baselineKeys),
    findingSlugs,
    texts,
    tasks,
  };
}

/** The graph findings after one rung, plus the scope and derive-write checks. */
export async function deriveRungFindings(
  runtime: StepEnv,
  opts: { iteration: number; state: State },
  setup: Pick<
    PmTurnSetup,
    "taskSnapshot" | "plansBefore" | "scope" | "scopePlans" | "bulletBaseline"
  >,
  round: number,
): Promise<string[]> {
  return (await deriveRungCheck(runtime, opts, setup, round, new Set()))
    .findings;
}

/**
 * Missing-file proof against a baseline, per plan: a plan with no baseline
 * entries is a first derive; an absent slug needs field lines to require a
 * file.
 */
function missingBulletFindings(
  texts: ReadonlyMap<string, string>,
  plans: readonly PlanText[],
  baseline: BulletBaseline,
  ignored: ReadonlySet<string>,
  cancelled: ReadonlySet<string>,
): string[] {
  const findings: string[] = [];
  const baselineTextsByRel = new Map<string, Map<string, string>>();
  for (const rel of Object.keys(baseline.plans).sort()) {
    const baselineForRel = new Map<string, string>();
    for (const [slug, text] of Object.entries(baseline.plans[rel] ?? {})) {
      baselineForRel.set(slug, text);
    }
    baselineTextsByRel.set(rel, baselineForRel);
  }
  for (const [slug, bullet] of [...currentBullets(plans).entries()].sort(
    ([a], [b]) => a.localeCompare(b),
  )) {
    if (ignored.has(slug) || cancelled.has(slug)) continue;
    const baselineTexts = baselineTextsByRel.get(bullet.rel);
    if (baselineTexts === undefined || baselineTexts.size === 0) {
      continue;
    }
    if (baselineTexts.get(slug) === bullet.text) {
      continue;
    }
    if (!baselineTexts.has(slug)) {
      const continuationLines = bullet.text.split(/\r?\n/u).slice(1);
      if (
        !continuationLines.some((line) => /^\s+-\s+[a-z][\w-]*:/iu.test(line))
      ) {
        continue;
      }
    }
    if (!texts.has(slug)) {
      findings.push(
        `task "${slug}" has no file persisted for its bullet in ${bullet.rel}; write the task file the bullet requires`,
      );
    }
  }
  return findings;
}

/**
 * Findings for a derive turn's writes, judged against the persisted task
 * files, not the outcome summary: a design-excerpt refresh does not bump
 * revision, so a changed bullet stays stale; deps-only applications the
 * baseline would advance are not stale; removed bullets are excluded (the
 * architect's plan-return finding, since the PM may not edit the plan).
 */
async function deriveWriteFindings(
  runtime: StepEnv,
  opts: {
    state: State;
    plans: readonly PlanText[];
    baseline: BulletBaseline | null;
    depsOnly: ReadonlySet<string>;
  },
): Promise<string[]> {
  const texts = await runtime.store.tasks.texts();
  const ignored = planDiffIgnoredSlugs(opts.state);
  const cancelled = new Set(
    opts.plans.flatMap((plan) => [...planCancellations(plan.text).keys()]),
  );
  const findings: string[] = [];
  if (opts.baseline !== null)
    findings.push(
      ...missingBulletFindings(
        texts,
        opts.plans,
        opts.baseline,
        ignored,
        cancelled,
      ),
    );
  const tasks = openTaskTexts(
    texts,
    opts.state,
    runtime.configs.process.taskTypes,
  );
  const knownPlans = new Set([
    ...runtime.store.plans.filesOnDisk().map((p) => p.rel),
    ...opts.plans.map((p) => p.rel),
  ]);
  const bulletEditList = bulletEdits(opts.plans, tasks, opts.baseline).filter(
    (edit) => !edit.missing,
  );
  const milestoneEditList = milestoneEdits(
    opts.plans,
    tasks,
    opts.baseline,
    knownPlans,
  );
  const keep = editKeepMap(bulletEditList);
  const milestoneKeep = editKeepMap(milestoneEditList);
  advanceDepsOnlyBaselines(
    keep,
    milestoneKeep,
    bulletEditList,
    milestoneEditList,
    opts.plans,
    tasks,
    opts.depsOnly,
  );
  const remainingBullet = bulletEditList.filter((e) => keep.has(e.slug));
  const remainingMilestone = milestoneEditList.filter(
    (e) => milestoneKeep.has(e.slug) && !keep.has(e.slug),
  );
  findings.push(
    ...bulletEditFindings([...remainingBullet, ...remainingMilestone]).map(
      (f) => f.finding,
    ),
  );
  return [...new Set(findings)];
}
