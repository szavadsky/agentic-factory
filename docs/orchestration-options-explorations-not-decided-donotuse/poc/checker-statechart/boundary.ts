/**
 * PoC: the boundary decision as an XState v5 statechart sample (no
 * differential; unit tests drive synthetic inputs and check outcomes).
 *
 * States that carry tags `awaiting-check` name work due for the executor; the
 * machine itself never runs a turn. Tests send a CHECK_OUTCOME event in place
 * of the executor.
 *
 * CONFIGURABLE (data injected by the caller):
 *   - which epics exist and the order they are visited (`input.epics`; the real
 *     kernel passes its bottom-up checkerEpics list as data);
 *   - each scope's checker budget (`input.windowGate` is the per-scope
 *     `consultGate({ plan: true, bound })` answer from checkerWindow);
 *   - the gate's ready-work predicate (`input.readyWork`, an injected guard);
 *   - the pending-steer flag (`input.pendingSteer`).
 *
 * LOCKED INVARIANTS (encoded as transitions, not configurable):
 *   - no plan -> no checker turn; the gate consults ("no plan exists");
 *   - a forced reason (relaunch, drained epic, urgent steer) -> exactly one
 *     status-only goal check when a plan exists, then consult; a status-only
 *     check never follows up, resumes dispatch, or consults by its verdict;
 *   - ordinary pass -> epic scopes in injected order, then goal; each scope
 *     checks or skips by its window gate; a skipped scope still contributes
 *     its sticky routing flag;
 *   - a checker round with continued work -> back to waves;
 *   - a PM ladder baseline exit -> waves with cause `PM ladder routed to the
 *     architect: <findings>`;
 *   - checker infra -> blocked;
 *   - gate order: forced reason, checker routing, no plan, pending steer,
 *     injected ready-work guard; a spent checker budget alone never consults
 *     and never routes.
 */
import {
  assign,
  initialTransition,
  setup,
  transition,
  type SnapshotFrom,
} from "xstate";

export type Scope = { kind: "goal" } | { kind: "epic"; epic: string };
export const GOAL: Scope = { kind: "goal" };

export interface ForcedInput {
  relaunch?: boolean;
  drainedEpics?: number;
  urgentSteer?: boolean;
}

export interface GateView {
  planExists: boolean;
  forcedReason: string | undefined;
  checkerRouted: boolean;
  pendingSteer: boolean;
  budgetSpent: boolean;
  routed: boolean;
  epics: readonly string[];
  epicIndex: number;
  currentScope: Scope | undefined;
}

export interface BoundaryInput {
  planExists: boolean;
  forced: ForcedInput;
  /** Epics to visit in order (the kernel's bottom-up list is data). */
  epics: readonly string[];
  /** Per-scope window gate answer: `consultGate` with plan=true. */
  windowGate: (scope: Scope) => "check" | "consult";
  /** Per-scope sticky routing flag: `checksSinceConsultRouted`. */
  windowRouted: (scope: Scope) => boolean;
  /** Per-scope budget flag (`planChecksSinceConsult(scope).length >= bound`). */
  windowBudgetSpent?: (scope: Scope) => boolean;
  /** Injected gate guard: dispatchable ready plan work remains. */
  readyWork: (view: GateView) => boolean;
  pendingSteer?: boolean;
}

export type CheckOutcome =
  | { kind: "infra"; cause?: string }
  | { kind: "baseline"; findings: readonly string[] }
  | { kind: "continued" }
  | { kind: "clean"; routed?: boolean };

export type BoundaryEvent = { type: "CHECK_OUTCOME"; outcome: CheckOutcome };

export interface CheckDue {
  scope: Scope;
  statusOnly: boolean;
}

export interface BoundaryContext {
  input: BoundaryInput;
  forcedReason: string | undefined;
  epicIndex: number;
  currentScope: Scope | undefined;
  routed: boolean;
  budgetSpent: boolean;
  cause: string | undefined;
  decision: "waves" | "consult" | "blocked" | undefined;
  /** Scopes whose checker turn was due, in order (observable work log). */
  checksDue: CheckDue[];
  /** Current checker state result kind once a check outcome arrives. */
  lastOutcome: CheckOutcome["kind"] | undefined;
}

export function forcedReasonOf(forced: ForcedInput): string | undefined {
  if (forced.relaunch === true) return "relaunch";
  if ((forced.drainedEpics ?? 0) > 0) return "drained epic escalation";
  if (forced.urgentSteer === true) return "urgent steer";
  return undefined;
}

export function scopeKey(scope: Scope): string {
  return scope.kind === "goal" ? "goal" : scope.epic;
}

function epicScope(epic: string): Scope {
  return { kind: "epic", epic };
}

function currentEpic(context: BoundaryContext): string | undefined {
  return context.input.epics[context.epicIndex];
}

function gateView(context: BoundaryContext): GateView {
  return {
    planExists: context.input.planExists,
    forcedReason: context.forcedReason,
    checkerRouted: context.routed,
    pendingSteer: context.input.pendingSteer === true,
    budgetSpent: context.budgetSpent,
    routed: context.routed,
    epics: context.input.epics,
    epicIndex: context.epicIndex,
    currentScope: context.currentScope,
  };
}

function cleanRouted(event: BoundaryEvent): boolean {
  if (event.outcome.kind !== "clean") return false;
  return event.outcome.routed === true;
}

function blockedCause(event: BoundaryEvent): string {
  if (event.outcome.kind === "infra") {
    return `plan checker stopped on infrastructure: ${event.outcome.cause ?? "unspecified"}`;
  }
  return "plan checker stopped on infrastructure: unspecified";
}

export const boundaryMachine = setup({
  types: {
    context: {} as BoundaryContext,
    events: {} as BoundaryEvent,
    input: {} as BoundaryInput,
  },
  guards: {
    noPlan: ({ context }) => !context.input.planExists,
    forced: ({ context }) => context.forcedReason !== undefined,
    hasEpic: ({ context }) =>
      context.epicIndex < context.input.epics.length,
    epicCheckDue: ({ context }) => {
      const epic = currentEpic(context);
      if (epic === undefined) return false;
      return context.input.windowGate(epicScope(epic)) === "check";
    },
    goalCheckDue: ({ context }) =>
      context.input.windowGate(GOAL) === "check",
    outcomeInfra: ({ event }) => event.outcome.kind === "infra",
    outcomeBaseline: ({ event }) => event.outcome.kind === "baseline",
    outcomeContinued: ({ event }) => event.outcome.kind === "continued",
    gateForced: ({ context }) => context.forcedReason !== undefined,
    gateRouted: ({ context }) => context.routed,
    gateNoPlan: ({ context }) => !context.input.planExists,
    gatePendingSteer: ({ context }) => context.input.pendingSteer === true,
    readyWork: ({ context }) => context.input.readyWork(gateView(context)),
  },
  actions: {
    enterStatusOnly: assign(({ context }) => ({
      currentScope: GOAL,
      checksDue: [
        ...context.checksDue,
        { scope: GOAL, statusOnly: true },
      ],
    })),
    beginEpic: assign(({ context }) => {
      const epic = currentEpic(context);
      if (epic === undefined) return {};
      const scope = epicScope(epic);
      return {
        currentScope: scope,
        checksDue: [
          ...context.checksDue,
          { scope, statusOnly: false },
        ],
      };
    }),
    skipEpic: assign(({ context }) => {
      const epic = currentEpic(context);
      if (epic === undefined) return { epicIndex: context.epicIndex + 1 };
      return {
        epicIndex: context.epicIndex + 1,
        currentScope: undefined,
        routed:
          context.routed ||
          context.input.windowRouted(epicScope(epic)),
      };
    }),
    beginGoal: assign(({ context }) => ({
      currentScope: GOAL,
      checksDue: [
        ...context.checksDue,
        { scope: GOAL, statusOnly: false },
      ],
    })),
    skipGoal: assign(({ context }) => ({
      currentScope: undefined,
      routed: context.routed || context.input.windowRouted(GOAL),
      budgetSpent: context.input.windowBudgetSpent?.(GOAL) ?? false,
    })),
    setBlockedCause: assign(({ event }) => ({
      decision: "blocked" as const,
      cause: blockedCause(event),
      lastOutcome: event.outcome.kind,
    })),
    setBaselineCause: assign(({ event }) => ({
      decision: "waves" as const,
      cause: `PM ladder routed to the architect: ${
        event.outcome.kind === "baseline"
          ? event.outcome.findings.join("; ")
          : ""
      }`,
      lastOutcome: event.outcome.kind,
    })),
    setContinuedWaves: assign(({ event }) => ({
      decision: "waves" as const,
      cause: undefined,
      lastOutcome: event.outcome.kind,
    })),
    // Epics advance to the next epic decision; the goal goes to the gate.
    finishClean: assign(({ context, event }) => {
      const scope = context.currentScope;
      return {
        routed:
          context.routed ||
          cleanRouted(event) ||
          context.input.windowRouted(scope ?? GOAL),
        epicIndex:
          scope?.kind === "epic" ? context.epicIndex + 1 : context.epicIndex,
        currentScope: undefined,
        lastOutcome: event.outcome.kind,
      };
    }),
    consultForced: assign(({ context }) => ({
      decision: "consult" as const,
      cause: context.forcedReason,
    })),
    consultRouted: assign({
      decision: "consult" as const,
      cause: "the plan checker routed to the architect",
    }),
    consultNoPlan: assign({
      decision: "consult" as const,
      cause: "no plan exists",
    }),
    consultPendingSteer: assign({
      decision: "consult" as const,
      cause: "a pending steer awaits the architect",
    }),
    wavesSkip: assign(({ context }) => ({
      decision: "waves" as const,
      cause: context.budgetSpent
        ? "dispatchable ready plan work remains and the checker budget is spent; consult skipped, dispatch resumes"
        : "dispatchable ready plan work exists; consult skipped, dispatch resumes",
    })),
    consultNoReady: assign({
      decision: "consult" as const,
      cause: "no dispatchable ready plan work remains",
    }),
  },
}).createMachine({
  id: "boundaryDecision",
  context: ({ input }) => ({
    input,
    forcedReason: forcedReasonOf(input.forced),
    epicIndex: 0,
    currentScope: undefined,
    routed: false,
    budgetSpent: false,
    cause: undefined,
    decision: undefined,
    checksDue: [],
    lastOutcome: undefined,
  }),
  initial: "start",
  states: {
    // No plan -> skip every check and let the gate answer (locked).
    // Forced reason with a plan -> one status-only goal check (locked).
    start: {
      always: [
        { guard: "noPlan", target: "gate" },
        {
          guard: "forced",
          actions: "enterStatusOnly",
          target: "statusOnlyGoalCheck",
        },
        { target: "epicDecision" },
      ],
    },
    statusOnlyGoalCheck: {
      tags: ["awaiting-check", "status-only"],
      meta: { work: "plancheck", scope: "goal", statusOnly: true },
      on: {
        CHECK_OUTCOME: [
          {
            guard: "outcomeInfra",
            actions: "setBlockedCause",
            target: "blocked",
          },
          // Locked: status only; the forced reason still forces the consult.
          { actions: "consultForced", target: "consult" },
        ],
      },
    },
    // CONFIGURABLE order: consume `input.epics` as supplied (bottom-up data).
    epicDecision: {
      always: [
        {
          guard: "epicCheckDue",
          actions: "beginEpic",
          target: "epicCheck",
        },
        {
          guard: "hasEpic",
          actions: "skipEpic",
          target: "epicDecision",
        },
        { target: "goalDecision" },
      ],
    },
    epicCheck: {
      tags: ["awaiting-check", "epic-check"],
      meta: { work: "plancheck", statusOnly: false },
      on: {
        CHECK_OUTCOME: [
          {
            guard: "outcomeInfra",
            actions: "setBlockedCause",
            target: "blocked",
          },
          {
            guard: "outcomeBaseline",
            actions: "setBaselineCause",
            target: "waves",
          },
          {
            guard: "outcomeContinued",
            actions: "setContinuedWaves",
            target: "waves",
          },
          { actions: "finishClean", target: "epicDecision" },
        ],
      },
    },
    goalDecision: {
      always: [
        {
          guard: "goalCheckDue",
          actions: "beginGoal",
          target: "goalCheck",
        },
        { actions: "skipGoal", target: "gate" },
      ],
    },
    goalCheck: {
      tags: ["awaiting-check", "goal-check"],
      meta: { work: "plancheck", scope: "goal", statusOnly: false },
      on: {
        CHECK_OUTCOME: [
          {
            guard: "outcomeInfra",
            actions: "setBlockedCause",
            target: "blocked",
          },
          {
            guard: "outcomeBaseline",
            actions: "setBaselineCause",
            target: "waves",
          },
          {
            guard: "outcomeContinued",
            actions: "setContinuedWaves",
            target: "waves",
          },
          { actions: "finishClean", target: "gate" },
        ],
      },
    },
    gate: {
      always: [
        {
          guard: "gateForced",
          actions: "consultForced",
          target: "consult",
        },
        {
          guard: "gateRouted",
          actions: "consultRouted",
          target: "consult",
        },
        {
          guard: "gateNoPlan",
          actions: "consultNoPlan",
          target: "consult",
        },
        {
          guard: "gatePendingSteer",
          actions: "consultPendingSteer",
          target: "consult",
        },
        {
          guard: "readyWork",
          actions: "wavesSkip",
          target: "waves",
        },
        {
          actions: "consultNoReady",
          target: "consult",
        },
      ],
    },
    waves: { type: "final", tags: ["waves"] },
    consult: { type: "final", tags: ["consult"] },
    blocked: { type: "final", tags: ["blocked"] },
  },
});

export type BoundarySnapshot = SnapshotFrom<typeof boundaryMachine>;

export function startBoundary(input: BoundaryInput): BoundarySnapshot {
  return initialTransition(boundaryMachine, input)[0];
}

export function completeCheck(
  snapshot: BoundarySnapshot,
  outcome: CheckOutcome,
): BoundarySnapshot {
  return transition(boundaryMachine, snapshot, {
    type: "CHECK_OUTCOME",
    outcome,
  })[0];
}

/** Whether the executor is being asked for a checker turn in this snapshot. */
export function awaitingCheck(snapshot: BoundarySnapshot): {
  scope: Scope;
  statusOnly: boolean;
} | null {
  if (!snapshot.hasTag("awaiting-check")) return null;
  const scope = snapshot.context.currentScope;
  if (scope === undefined) return null;
  return {
    scope,
    statusOnly: snapshot.hasTag("status-only"),
  };
}

export interface BoundaryOutput {
  state: string;
  decision: BoundaryContext["decision"];
  cause: string | undefined;
  routed: boolean;
  budgetSpent: boolean;
  checksDue: CheckDue[];
}

export function boundaryOutput(snapshot: BoundarySnapshot): BoundaryOutput {
  return {
    state: String(snapshot.value),
    decision: snapshot.context.decision,
    cause: snapshot.context.cause,
    routed: snapshot.context.routed,
    budgetSpent: snapshot.context.budgetSpent,
    checksDue: snapshot.context.checksDue,
  };
}
