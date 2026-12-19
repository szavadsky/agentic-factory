/**
 * One stall rung's validation: the turn's task writes, concern judgements
 * and stall routes, split into hard findings (fail the rung) and unjudged
 * listed items (defer to the next concern turn).
 */

import { DEFAULT_PARK_AMENDS } from "../../config.js";
import type { ForwardedConcern } from "../../context-pack/types.js";
import { derive, knownDebtIds, type OpenDebt } from "../../derive.js";
import { stallProvenance, steerProvenance, type Steer } from "../../mailbox.js";
import type {
  KernelRuntime,
  Outcome,
  StallDecision,
  StallRouteEntry,
  State,
  SteerRoute,
  TaskFile,
} from "../../types.js";
import { concernHoldProblem, holdPresent } from "../holds.js";
import { reconcileTurn } from "../reconcile.js";
import type {
  PlanSnapshot,
  PmScope,
  RunningSlugs,
  StallTurnValidation,
} from "../types.js";
import { amendsUsed, decisionFindings, heldSlugs } from "../validation.js";
import { concernWrites } from "./concern-funnel.js";
import type { ConcernWrites } from "./concern-funnel-types.js";
import { steerRouteFindings } from "./steer-validate.js";

export async function validateStallTurn(
  runtime: KernelRuntime,
  opts: {
    iteration: number;
    state: State;
    round: number;
    slugs: string[];
    running?: RunningSlugs;
    steerClaim?: readonly Steer[];
    steerScope?: PmScope;
  },
  plansBefore: readonly PlanSnapshot[],
  taskSnapshot: Map<string, string>,
  outcome: Outcome | undefined,
  concerns: readonly ForwardedConcern[],
  debts: readonly OpenDebt[],
): Promise<StallTurnValidation> {
  const { findings, texts, tasks, parseFindings } = await reconcileTurn(
    runtime,
    opts,
    plansBefore,
    taskSnapshot,
  );
  const cited = new Set(tasks.flatMap((task) => task.concerns ?? []));
  const unjudged: { id: string; message: string }[] = [];
  for (const concern of concerns) {
    const problem = await concernHoldProblem(runtime, concern, tasks, cited);
    if (!problem) continue;
    if (problem.unjudged) {
      unjudged.push({ id: concern.id, message: problem.message });
    } else {
      findings.push(problem.message);
    }
  }
  const closedDebts = new Set(
    (outcome?.debtClosed ?? []).map((entry) => entry.id),
  );
  for (const debt of debts) {
    if (!debt.id || cited.has(debt.id) || closedDebts.has(debt.id)) continue;
    if (await holdPresent(runtime, debt.id)) continue;
    unjudged.push({
      id: debt.id,
      message: `debt ${debt.id} is left unjudged; cite it in a task's \`concerns:\`, close it with \`debtClosed\`, or leave it with an empty \`${debt.id}.yaml\``,
    });
  }
  const records = await runtime.store.listRecords();
  const used = amendsUsed(records, opts.iteration);
  const writes = concernWrites({
    iteration: opts.iteration,
    state: derive(tasks, records, runtime.configs.process.flows),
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
  const taskBySlug = new Map(tasks.map((task) => [task.slug, task]));
  const justified = justifiedWrites(
    taskSnapshot,
    texts,
    taskBySlug,
    writes.folded,
  );

  const routes = outcome?.stallRoutes;
  if (!routes && opts.slugs.length > 0) {
    findings.push(
      `stall turn lists no stallRoutes; route each parked slug (${opts.slugs.join(", ")}) as amend|cancel|replace|split|leave`,
    );
    findings.push(
      ...(await claimedSteerFindings(
        runtime,
        opts,
        taskSnapshot,
        outcome,
        { texts, tasks, parseFindings },
        justified,
      )),
    );
    return {
      findings: [...new Set(findings)],
      unjudged,
      folded: [...writes.folded],
    };
  }
  const scan = scanStallRoutes(routes ?? [], opts.slugs, texts);
  for (const [slug, action] of scan.actionOf) {
    if (action === "amend") justified.add(slug);
  }
  findings.push(...scan.findings);
  const { steerFixed, steerCreated } = steerWritePartition(
    opts.steerClaim,
    outcome,
    taskSnapshot,
    texts,
    taskBySlug,
    writes.folded,
    scan.actionOf,
  );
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
        steerFixed,
        steerCreated,
      )),
    );
  }
  findings.push(
    ...(await claimedSteerFindings(
      runtime,
      opts,
      taskSnapshot,
      outcome,
      { texts, tasks, parseFindings },
      justified,
    )),
  );
  return {
    findings: [...new Set(findings)],
    unjudged,
    folded: [...writes.folded],
  };
}

/**
 * Partition the turn's writes into steer-created slugs (new tasks whose
 * steer provenance was routed task|spike) and steer-fixed slugs (changed
 * pre-existing tasks when a claimed route is task, excluding folded and
 * amend-actioned slugs).
 */
function steerWritePartition(
  steerClaim: readonly Steer[] | undefined,
  outcome: Outcome | undefined,
  taskSnapshot: ReadonlyMap<string, string>,
  texts: ReadonlyMap<string, string>,
  taskBySlug: ReadonlyMap<string, TaskFile>,
  folded: ReadonlySet<string>,
  actionOf: ReadonlyMap<string, StallDecision>,
): { steerFixed: Set<string>; steerCreated: Set<string> } {
  const claimedIds = new Set((steerClaim ?? []).map((s) => s.id));
  const routesBySteer = new Map(
    (outcome?.steerRoutes ?? [])
      .filter((e) => claimedIds.has(e.steer))
      .map((e) => [e.steer, e.route] as const),
  );
  return {
    steerFixed: steerFixedSlugs(
      routesBySteer,
      taskSnapshot,
      texts,
      folded,
      actionOf,
    ),
    steerCreated: steerCreatedSlugs(
      routesBySteer,
      taskSnapshot,
      texts,
      taskBySlug,
    ),
  };
}

function steerCreatedSlugs(
  routesBySteer: ReadonlyMap<string, SteerRoute>,
  taskSnapshot: ReadonlyMap<string, string>,
  texts: ReadonlyMap<string, string>,
  taskBySlug: ReadonlyMap<string, TaskFile>,
): Set<string> {
  const steerCreated = new Set<string>();
  for (const slug of texts.keys()) {
    if (taskSnapshot.has(slug)) continue;
    const task = taskBySlug.get(slug);
    if (!task) continue;
    const sourceSteer = steerProvenance(task.source);
    if (!sourceSteer) continue;
    const route = routesBySteer.get(sourceSteer);
    if (route === "task" || route === "spike") steerCreated.add(slug);
  }
  return steerCreated;
}

function steerFixedSlugs(
  routesBySteer: ReadonlyMap<string, SteerRoute>,
  taskSnapshot: ReadonlyMap<string, string>,
  texts: ReadonlyMap<string, string>,
  folded: ReadonlySet<string>,
  actionOf: ReadonlyMap<string, StallDecision>,
): Set<string> {
  const steerFixed = new Set<string>();
  if (![...routesBySteer.values()].some((route) => route === "task")) {
    return steerFixed;
  }
  const foldedSet = new Set<string>(folded);
  for (const [slug, text] of texts) {
    if (!taskSnapshot.has(slug)) continue;
    if (text === taskSnapshot.get(slug)) continue;
    if (foldedSet.has(slug)) continue;
    if (actionOf.get(slug) === "amend") continue;
    steerFixed.add(slug);
  }
  return steerFixed;
}

function justifiedWrites(
  taskSnapshot: ReadonlyMap<string, string>,
  texts: ReadonlyMap<string, string>,
  taskBySlug: ReadonlyMap<string, TaskFile>,
  folded: ReadonlySet<string>,
): Set<string> {
  const justified = new Set<string>(folded);
  for (const slug of texts.keys()) {
    if (taskSnapshot.has(slug)) continue;
    const task = taskBySlug.get(slug);
    if (!task) continue;
    if (steerProvenance(task.source)) continue;
    justified.add(slug);
  }
  return justified;
}

async function claimedSteerFindings(
  runtime: KernelRuntime,
  opts: { steerClaim?: readonly Steer[]; steerScope?: PmScope },
  taskSnapshot: Parameters<typeof steerRouteFindings>[2],
  outcome: Parameters<typeof steerRouteFindings>[3],
  turn: Parameters<typeof steerRouteFindings>[4],
  justified: Parameters<typeof steerRouteFindings>[5],
): Promise<string[]> {
  if (!opts.steerClaim) return [];
  return steerRouteFindings(
    runtime,
    {
      scope: opts.steerScope,
      claim: opts.steerClaim,
      // a claimed steer this PM leaves unrouted queues for one later steer
      // turn; it never fails the concern rung, while a route it does carry
      // is validated in full.
      requireRoutes: false,
    },
    taskSnapshot,
    outcome,
    turn,
    justified,
  );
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
  steerFixed?: ReadonlySet<string>,
  steerCreated?: ReadonlySet<string>,
): Promise<string[]> {
  const bySlug = new Map(tasks.map((task) => [task.slug, task]));
  const created = [...texts.keys()]
    .filter((slug) => !taskSnapshot.has(slug))
    .filter((slug) => !writes.filed.has(slug))
    .filter((slug) => !steerCreated?.has(slug));
  const turn = opts.slugs.length > 0 ? "stall" : "concerns";
  const findings = stallProvenanceFindings(
    created,
    bySlug,
    opts.iteration,
    turn,
  );
  findings.push(
    ...decisionFindings({
      turn,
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
      fixed: new Set([...writes.folded, ...(steerFixed ?? [])]),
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
  turn: "stall" | "concerns",
): string[] {
  const findings: string[] = [];
  for (const slug of created) {
    const task = bySlug.get(slug);
    if (!task) continue;
    if (stallProvenance(task.source) !== String(iteration)) {
      findings.push(
        turn === "concerns"
          ? `new task "${slug}" has no provenance concern: ${iteration}; a concerns turn creates tasks only as a listed concern's follow-up with source concern: ${iteration}`
          : `new task "${slug}" has no provenance stall: ${iteration}; a stall turn creates tasks only with source stall: ${iteration}`,
      );
    }
  }
  return findings;
}
