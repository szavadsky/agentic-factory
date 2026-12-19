/**
 * PoC: the checker/consult bookkeeping as one XState v5 statechart per scope
 * (goal = no architect, or one epic), folded from append-only step records.
 *
 * The machine never runs a turn. A record is classified into an event; the
 * event's assign computes the next context (the pure fold). States track the
 * sticky referral window (`open` / `referred`); context holds the per-scope
 * round counter, the retained checks/routes needed for `planCheckRouted`, and
 * the latest resume summons per iteration.
 *
 * Parity target (real kernel functions):
 *   plan-check.ts      planChecksSinceConsult, consultGate
 *   boundary-checker.ts nextCheckerRound, planCheckRouted, checksSinceConsultRouted
 *   resume.ts          planCheckSummonsArchitect
 */

import {
  assign,
  initialTransition,
  setup,
  transition,
  type SnapshotFrom,
} from "xstate";

import type {
  PlanCheckVerdict,
  StepRecord,
} from "../../../../plugins/software-factory/src/kernel/types.js";

/** Kernel step constants mirrored here so the classifier does not import the kernel. */
export const PLAN_CHECK_STEP = "plancheck";
export const PLAN_CHECK_ROUTES_STEP = "plan-check-routes";

export type Scope = { kind: "goal" } | { kind: "epic"; epic: string };
export type RouteAction = "continue" | "leave";

export interface RouteEntry {
  slug: string;
  action: RouteAction;
}

export interface CheckEntry {
  seq: number;
  iteration: number;
  /** `undefined` when the record carries no planCheck report (or no outcome). */
  verdict: PlanCheckVerdict | undefined;
  followUpSlugs: string[];
}

/** An ended `plan-check-routes` record, accepted (`routes` array) or failed (`routes` undefined). */
export interface RouteRecordEntry {
  seq: number;
  iteration: number;
  /** `planCheckFindings` was non-empty: the PM ladder exited architect with baseline findings. */
  hasFindings: boolean;
  /** `outcome.planCheckRoutes`, or undefined when the record carries none. */
  routes: RouteEntry[] | undefined;
}

export interface ResumeEntry {
  seq: number;
  summons: boolean;
}

export interface CheckerContext {
  scope: Scope;
  bound: number;
  /** Max seq of a counted scope consult seen so far; absent before the first consult. */
  lastConsultSeq: number | undefined;
  /** Counted checker turns in the current window (same as `checks.length`). */
  checksUsed: number;
  checks: CheckEntry[];
  routes: RouteRecordEntry[];
  /** Sticky referral flag across the window (`checksSinceConsultRouted`). */
  routed: boolean;
  routedReason: string | undefined;
  /** Latest non-recovery-sealed agent plancheck per iteration, for resume. */
  resumeSummons: Record<string, ResumeEntry>;
}

export type CheckerEvent =
  | {
      type: "CHECK_COUNTED";
      seq: number;
      iteration: number;
      verdict: PlanCheckVerdict | undefined;
      followUpSlugs: string[];
    }
  | {
      type: "ROUTES_RECORDED";
      seq: number;
      iteration: number;
      hasFindings: boolean;
      routes: RouteEntry[] | undefined;
    }
  | { type: "CONSULT"; seq: number }
  | {
      type: "RESUME_OBSERVED";
      seq: number;
      iteration: number;
      summons: boolean;
    };

export interface CheckerInput {
  scope: Scope;
  bound: number;
}

export function scopeArchitect(scope: Scope): string | undefined {
  return scope.kind === "goal" ? undefined : scope.epic;
}

/** `isRecoverySealedCrash`: infra crash sealed by launch recovery. */
export function recoverySealedCrash(record: StepRecord): boolean {
  const stop = record.stop;
  return (
    stop !== undefined &&
    stop.kind === "infra" &&
    stop.cause === "crash" &&
    record.orphan?.closedBy === "recovery"
  );
}

/** `isCountedRecord`: an ended record that is not a recovery-sealed crash. */
export function countedRecord(record: StepRecord): boolean {
  return record.endedAt !== undefined && !recoverySealedCrash(record);
}

/**
 * Whether the record resets this scope's window: a counted agent `architect`
 * resets every scope, and a counted agent `subarchitect` resets its own epic.
 */
export function resetsScope(record: StepRecord, scope: Scope): boolean {
  if (record.actor !== "agent" || !countedRecord(record)) return false;
  if (record.step === "architect") return true;
  return (
    scope.kind === "epic" &&
    record.step === "subarchitect" &&
    record.architect === scope.epic
  );
}

/**
 * Classifies one raw record into at most one event for this scope.
 *
 * - counted checker turn for this scope -> CHECK_COUNTED (verdict + follow-ups)
 * - other non-sealed agent checker turn -> RESUME_OBSERVED (summons only;
 *   real planCheckSummonsArchitect is not scoped and does not require endedAt)
 * - recovery-sealed crash (or any sealed plancheck) -> null (ignored)
 * - ended routes record -> ROUTES_RECORDED (accepted routes, baseline
 *   findings, or a failed record with `routes: undefined`)
 * - counted goal architect / own subarchitect -> CONSULT (window reset)
 */
export function classifyRecord(
  record: StepRecord,
  scope: Scope,
): CheckerEvent | null {
  if (record.step === PLAN_CHECK_STEP && record.actor === "agent") {
    if (recoverySealedCrash(record)) return null;
    const verdict = record.outcome?.planCheck?.verdict;
    const summons = (verdict ?? "architect") === "architect";
    if (
      record.architect === scopeArchitect(scope) &&
      countedRecord(record)
    ) {
      const followUpSlugs = (
        record.outcome?.planCheck?.followUps ?? []
      ).map((followUp) => followUp.slug);
      return {
        type: "CHECK_COUNTED",
        seq: record.seq,
        iteration: record.iteration,
        verdict,
        followUpSlugs,
      };
    }
    return {
      type: "RESUME_OBSERVED",
      seq: record.seq,
      iteration: record.iteration,
      summons,
    };
  }
  if (record.step === PLAN_CHECK_ROUTES_STEP) {
    if (record.endedAt === undefined) return null;
    const rawRoutes = record.outcome?.planCheckRoutes;
    return {
      type: "ROUTES_RECORDED",
      seq: record.seq,
      iteration: record.iteration,
      hasFindings: (record.planCheckFindings?.length ?? 0) > 0,
      routes:
        rawRoutes === undefined
          ? undefined
          : rawRoutes.map((entry) => ({
              slug: entry.slug,
              action: entry.action,
            })),
    };
  }
  if (resetsScope(record, scope)) {
    return { type: "CONSULT", seq: record.seq };
  }
  return null;
}

/** Mirrors `planCheckRouted` for one retained check against retained routes. */
export function checkRouted(
  check: CheckEntry,
  routes: readonly RouteRecordEntry[],
): { routed: boolean; reason?: string } {
  if (check.verdict !== "progress") {
    return {
      routed: true,
      reason:
        check.verdict === undefined
          ? "plan check has no progress verdict"
          : `plan check verdict ${check.verdict}`,
    };
  }
  if (check.followUpSlugs.length === 0) return { routed: false };
  const slugs = new Set(check.followUpSlugs);
  const matching = routes.filter(
    (route) =>
      route.iteration === check.iteration && route.seq > check.seq,
  );
  if (matching.some((route) => route.hasFindings)) {
    return {
      routed: true,
      reason: "PM ladder architect exit with baseline findings",
    };
  }
  const accepted = matching.filter((route) => route.routes !== undefined);
  if (accepted.length === 0) {
    return {
      routed: true,
      reason: "uncommitted follow-ups: no accepted routes record",
    };
  }
  const leave = accepted
    .flatMap((route) => route.routes ?? [])
    .find((entry) => entry.action === "leave" && slugs.has(entry.slug));
  if (leave !== undefined) {
    return { routed: true, reason: `leave route for ${leave.slug}` };
  }
  return { routed: false };
}

function computeRouted(
  checks: readonly CheckEntry[],
  routes: readonly RouteRecordEntry[],
): { routed: boolean; reason?: string } {
  const sorted = [...checks].sort((a, b) => a.seq - b.seq);
  for (const check of sorted) {
    const detail = checkRouted(check, routes);
    if (detail.routed) return detail;
  }
  return { routed: false };
}

function withRouted(context: CheckerContext): CheckerContext {
  const result = computeRouted(context.checks, context.routes);
  return { ...context, routed: result.routed, routedReason: result.reason };
}

function updateResume(
  current: Record<string, ResumeEntry>,
  iteration: number,
  seq: number,
  summons: boolean,
): Record<string, ResumeEntry> {
  const key = String(iteration);
  const previous = current[key];
  if (previous !== undefined && previous.seq >= seq) return current;
  return { ...current, [key]: { seq, summons } };
}

function prospectiveContext(
  context: CheckerContext,
  event: CheckerEvent,
): CheckerContext {
  switch (event.type) {
    case "CHECK_COUNTED": {
      const summons = (event.verdict ?? "architect") === "architect";
      const resumeSummons = updateResume(
        context.resumeSummons,
        event.iteration,
        event.seq,
        summons,
      );
      if (
        context.lastConsultSeq !== undefined &&
        event.seq <= context.lastConsultSeq
      ) {
        return { ...context, resumeSummons };
      }
      const check: CheckEntry = {
        seq: event.seq,
        iteration: event.iteration,
        verdict: event.verdict,
        followUpSlugs: event.followUpSlugs,
      };
      const checks = [...context.checks, check];
      return withRouted({
        ...context,
        resumeSummons,
        checks,
        checksUsed: checks.length,
      });
    }
    case "RESUME_OBSERVED":
      return {
        ...context,
        resumeSummons: updateResume(
          context.resumeSummons,
          event.iteration,
          event.seq,
          event.summons,
        ),
      };
    case "ROUTES_RECORDED": {
      if (
        context.lastConsultSeq !== undefined &&
        event.seq <= context.lastConsultSeq
      ) {
        return context;
      }
      const routes = [
        ...context.routes,
        {
          seq: event.seq,
          iteration: event.iteration,
          hasFindings: event.hasFindings,
          routes: event.routes,
        },
      ];
      return withRouted({ ...context, routes });
    }
    case "CONSULT": {
      const lastConsultSeq =
        context.lastConsultSeq === undefined
          ? event.seq
          : Math.max(context.lastConsultSeq, event.seq);
      const checks = context.checks.filter(
        (check) => check.seq > lastConsultSeq,
      );
      const routes = context.routes.filter(
        (route) => route.seq > lastConsultSeq,
      );
      return withRouted({
        ...context,
        lastConsultSeq,
        checks,
        routes,
        checksUsed: checks.length,
      });
    }
  }
}

const windowOn = {
  CHECK_COUNTED: [
    {
      guard: "prospectiveRouted" as const,
      actions: "applyEvent" as const,
      target: "referred",
    },
    {
      actions: "applyEvent" as const,
      target: "open",
    },
  ],
  ROUTES_RECORDED: [
    {
      guard: "prospectiveRouted" as const,
      actions: "applyEvent" as const,
      target: "referred",
    },
    {
      actions: "applyEvent" as const,
      target: "open",
    },
  ],
  CONSULT: [
    {
      guard: "prospectiveRouted" as const,
      actions: "applyEvent" as const,
      target: "referred",
    },
    {
      actions: "applyEvent" as const,
      target: "open",
    },
  ],
  RESUME_OBSERVED: {
    actions: "applyEvent" as const,
  },
};

/** One shared setup: the same machine serves the goal scope and every epic scope. */
export const checkerWindowMachine = setup({
  types: {
    context: {} as CheckerContext,
    events: {} as CheckerEvent,
    input: {} as CheckerInput,
  },
  guards: {
    prospectiveRouted: ({ context, event }) =>
      prospectiveContext(context, event).routed,
  },
  actions: {
    applyEvent: assign(({ context, event }) => prospectiveContext(context, event)),
  },
}).createMachine({
  id: "checkerWindow",
  context: ({ input }) => ({
    scope: input.scope,
    bound: input.bound,
    lastConsultSeq: undefined,
    checksUsed: 0,
    checks: [],
    routes: [],
    routed: false,
    routedReason: undefined,
    resumeSummons: {},
  }),
  initial: "open",
  states: {
    open: { on: windowOn },
    referred: { on: windowOn },
  },
});

export type ScopeSnapshot = SnapshotFrom<typeof checkerWindowMachine>;

/** Initial snapshot for one scope machine instance. */
export function startScope(scope: Scope, bound: number): ScopeSnapshot {
  return initialTransition(checkerWindowMachine, { scope, bound })[0];
}

/** Pure fold of one record into this scope's snapshot. */
export function foldRecord(
  snapshot: ScopeSnapshot,
  record: StepRecord,
  scope: Scope,
): ScopeSnapshot {
  const event = classifyRecord(record, scope);
  if (event === null) return snapshot;
  return transition(checkerWindowMachine, snapshot, event)[0];
}

/** Pure transition for tests that drive events directly. */
export function sendEvent(
  snapshot: ScopeSnapshot,
  event: CheckerEvent,
): ScopeSnapshot {
  return transition(checkerWindowMachine, snapshot, event)[0];
}

export interface CheckerOutputs {
  checksUsed: number;
  nextRound: number;
  routedSinceConsult: boolean;
  routedReason: string | undefined;
  budgetSpent: boolean;
  gateWithPlan: "check" | "consult";
  gateWithoutPlan: "check" | "consult";
  latestVerdict: PlanCheckVerdict | undefined;
}

/** Derived outputs matching the real query functions. */
export function outputsOf(context: CheckerContext): CheckerOutputs {
  const sorted = [...context.checks].sort((a, b) => a.seq - b.seq);
  const latestVerdict = sorted.at(-1)?.verdict;
  const budgetSpent = context.checksUsed >= context.bound;
  const gateWithPlan: "check" | "consult" =
    context.checksUsed >= context.bound
      ? "consult"
      : latestVerdict === "architect"
        ? "consult"
        : "check";
  return {
    checksUsed: context.checksUsed,
    nextRound: context.checksUsed + 1,
    routedSinceConsult: context.routed,
    routedReason: context.routedReason,
    budgetSpent,
    gateWithPlan,
    gateWithoutPlan: "consult",
    latestVerdict,
  };
}

/** Per-check routing detail for differential evidence. */
export function checkRoutedDetails(
  context: CheckerContext,
): Array<{ seq: number; routed: boolean; reason?: string }> {
  return [...context.checks]
    .sort((a, b) => a.seq - b.seq)
    .map((check) => ({
      seq: check.seq,
      ...checkRouted(check, context.routes),
    }));
}

/** `planCheckSummonsArchitect(records, iteration)` folded: latest non-sealed agent check. */
export function summonsArchitectAt(
  context: CheckerContext,
  iteration: number,
): boolean {
  return context.resumeSummons[String(iteration)]?.summons ?? false;
}
