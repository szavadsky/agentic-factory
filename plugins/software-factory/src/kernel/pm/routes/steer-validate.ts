/** The steer turn's route, answer and hold validation. */

import type { StepEnv } from "../../acceptance/types.js";
import { formatSteerRoute, isArchitectRoute } from "../../mailbox.js";
import type {
  KernelRuntime,
  Outcome,
  State,
  SteerRoute,
  TaskFile,
} from "../../types.js";
import {
  architectHoldProblem,
  selfHoldProblem,
  stallHoldProblem,
} from "../holds.js";
import { reconcileTurn } from "../reconcile.js";
import { scopeWriteFindings } from "../rules.js";
import { registeredEpicNames, scopeEpic, steerEpicOf } from "../scope.js";
import type { ClaimedSteer } from "../turn-check-types.js";
import type { PlanSnapshot, PmScope, SteerRouteEntry } from "../types.js";
import { steerWriteFindings } from "./steer-writes.js";

export async function validateSteerTurn(
  runtime: StepEnv,
  opts: {
    iteration: number;
    state: State;
    round: number;
    claim: readonly ClaimedSteer[];
    scope?: PmScope;
    /** Steers attributed to several epics: one answer cannot serve them all. */
    sharedSteers?: ReadonlySet<string>;
    requireRoutes?: boolean;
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
  const routeFindings = await steerRouteFindings(
    runtime,
    {
      scope: opts.scope,
      claim: opts.claim,
      sharedSteers: opts.sharedSteers,
      requireRoutes: opts.requireRoutes,
    },
    taskSnapshot,
    outcome,
    { texts, tasks, parseFindings },
  );
  return [...new Set([...findings, ...routeFindings])];
}

export async function steerRouteFindings(
  runtime: StepEnv,
  opts: {
    scope?: PmScope;
    claim: readonly ClaimedSteer[];
    /** Steers attributed to several epics: one answer cannot serve them all. */
    sharedSteers?: ReadonlySet<string>;
    requireRoutes?: boolean;
  },
  taskSnapshot: Map<string, string>,
  outcome: Outcome | undefined,
  turn: Pick<
    Awaited<ReturnType<typeof reconcileTurn>>,
    "texts" | "tasks" | "parseFindings"
  >,
  justified?: Parameters<typeof steerWriteFindings>[6],
): Promise<string[]> {
  const { texts, tasks, parseFindings } = turn;
  const findings: string[] = [];
  const routes = outcome?.steerRoutes ?? [];
  const claimed = new Set(opts.claim.map((steer) => steer.id));
  const scan = scanSteerRoutes(routes, claimed);
  findings.push(...scan.findings);
  findings.push(
    ...steerScopeFindings(runtime, opts.scope ?? { kind: "goal" }, opts.claim),
  );
  findings.push(
    ...steerAttributionFindings(
      runtime,
      opts.scope ?? { kind: "goal" },
      routes,
      claimed,
    ),
  );
  findings.push(...sharedSteerFindings(routes, opts.sharedSteers));
  if (opts.requireRoutes !== false) {
    findings.push(...unroutedSteerFindings(opts.claim, scan.routeOf));
  }
  findings.push(
    ...(await steerRouteDetailFindings(runtime, routes, claimed, tasks)),
  );
  findings.push(
    ...scopeWriteFindings(
      opts.scope ?? { kind: "goal" },
      taskSnapshot,
      texts,
      tasks,
    ),
  );
  if (parseFindings.length === 0) {
    findings.push(
      ...steerWriteFindings(
        routes,
        claimed,
        scan.routeOf,
        taskSnapshot,
        texts,
        tasks,
        justified,
      ),
    );
  }
  return findings;
}

/**
 * A steer claimed by the wrong scope: the live sink refuses a foreign steer,
 * and a claim that still carries one is rejected here, so no path lets a PM
 * route another epic's steer or the goal's.
 */
function steerScopeFindings(
  runtime: StepEnv,
  scope: PmScope,
  claim: readonly ClaimedSteer[],
): string[] {
  const epic = scopeEpic(scope);
  const epicOf = steerEpicOf(runtime, claim);
  const mine =
    epic === undefined
      ? "the goal PM routes only goal-level steers"
      : `the PM for epic ${epic} routes only epic ${epic} steers`;
  const findings: string[] = [];
  for (const steer of claim) {
    const owner = epicOf.get(steer.id);
    if (owner === epic) continue;
    const theirs = owner === undefined ? "goal-level" : `epic ${owner}'s`;
    findings.push(`steer "${steer.id}" is ${theirs}; ${mine}`);
  }
  return findings;
}

/**
 * Epic attribution is goal-only: an architect route names epics so the goal
 * PM can hand the steer to their PMs. Those epics must be active in the
 * register at depth 2.
 */
function steerAttributionFindings(
  runtime: StepEnv,
  scope: PmScope,
  routes: readonly SteerRouteEntry[],
  claimed: ReadonlySet<string>,
): string[] {
  const epic = scopeEpic(scope);
  const registered = new Set(registeredEpicNames(runtime));
  const findings: string[] = [];
  for (const entry of routes) {
    if (!claimed.has(entry.steer) || !entry.epics) continue;
    if (epic !== undefined) {
      findings.push(
        `steer "${entry.steer}" carries epics; only the goal PM may attribute steers to epics`,
      );
      continue;
    }
    if (registered.size === 0) {
      findings.push(
        `steer "${entry.steer}" carries epics but no epics are registered at depth 1`,
      );
      continue;
    }
    if (entry.route !== "architect") {
      findings.push(
        `steer "${entry.steer}" carries epics but routes ${formatSteerRoute(entry.route)}; attribution hands the steer to epic PMs, so route it architect`,
      );
    }
    for (const named of entry.epics) {
      if (!registered.has(named)) {
        findings.push(
          `steer "${entry.steer}" attributes unknown epic "${named}"; the register names no active epic "${named}"`,
        );
      }
    }
  }
  return findings;
}

/** Each claimed steer is routed once, and only claimed steers are routed. */
function scanSteerRoutes(
  routes: readonly SteerRouteEntry[],
  claimed: ReadonlySet<string>,
): { routeOf: Map<string, SteerRoute>; findings: string[] } {
  const seen = new Set<string>();
  const routeOf = new Map<string, SteerRoute>();
  const findings: string[] = [];
  for (const entry of routes) {
    if (seen.has(entry.steer)) {
      findings.push(
        `steer "${entry.steer}" is routed twice; route each claimed steer once`,
      );
      continue;
    }
    seen.add(entry.steer);
    routeOf.set(entry.steer, entry.route);
    if (!claimed.has(entry.steer)) {
      findings.push(
        `steer "${entry.steer}" was not claimed this turn; route only the pending steers from this turn`,
      );
    }
  }
  return { routeOf, findings };
}

/**
 * A task answer moves the steer out of the inbox and a spike hides it until
 * its task settles, so a sibling epic's architect route would never reach its
 * architect.
 */
function sharedSteerFindings(
  routes: readonly SteerRouteEntry[],
  shared: ReadonlySet<string> | undefined,
): string[] {
  return routes
    .filter(
      (entry) =>
        shared?.has(entry.steer) &&
        (entry.route === "task" || entry.route === "spike"),
    )
    .map(
      (entry) =>
        `steer "${entry.steer}" is attributed to several epics; route it architect, not task or spike`,
    );
}

function unroutedSteerFindings(
  claim: readonly ClaimedSteer[],
  routeOf: ReadonlyMap<string, SteerRoute>,
): string[] {
  const findings: string[] = [];
  for (const steer of claim) {
    if (!routeOf.has(steer.id)) {
      findings.push(
        `steer "${steer.id}" has no route; route each claimed steer as task|spike|intent|architect|stall or {architect: id}`,
      );
    }
  }
  return findings;
}

/** The answer and hold each route must carry, and the self-hold guard. */
async function steerRouteDetailFindings(
  runtime: StepEnv,
  routes: readonly SteerRouteEntry[],
  claimed: ReadonlySet<string>,
  tasks: readonly TaskFile[],
): Promise<string[]> {
  const findings: string[] = [];
  for (const entry of routes) {
    if (!claimed.has(entry.steer)) continue;
    findings.push(...steerAnswerFindings(entry));
    findings.push(...(await steerHoldFindings(runtime, entry, tasks)));
  }
  return findings;
}

/** Only a task route answers now; every other route carries no answer. */
function steerAnswerFindings(entry: SteerRouteEntry): string[] {
  const answer = entry.answer?.trim() ?? "";
  if (entry.route === "task") {
    return answer
      ? []
      : [
          `steer "${entry.steer}" routed task needs an answer; the PM answers a task steer in the outbox now`,
        ];
  }
  return answer
    ? [
        `steer "${entry.steer}" routed ${formatSteerRoute(entry.route)} must not carry an answer; only task answers now`,
      ]
    : [];
}

async function steerHoldFindings(
  runtime: StepEnv,
  entry: SteerRouteEntry,
  tasks: readonly TaskFile[],
): Promise<string[]> {
  const findings: string[] = [];
  if (entry.route === "stall") {
    const problem = await stallHoldProblem(runtime, entry.steer);
    if (problem) findings.push(problem);
  }
  if (entry.route === "intent" || isArchitectRoute(entry.route)) {
    const label = entry.route === "intent" ? "intent" : "architect";
    const problem = await architectHoldProblem(runtime, entry.steer, label);
    if (problem) findings.push(problem);
  }
  const selfHeld = await selfHoldProblem(runtime, entry.steer, tasks);
  if (selfHeld) findings.push(selfHeld);
  return findings;
}
