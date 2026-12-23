import type { LiveAgents, SessionRef, Stop } from "../../harness/types.js";
import type { ForwardedConcern } from "../context-pack/types.js";
import type { OpenDebt } from "../derive.js";
import type { Steer } from "../mailbox.js";
import type { PlanFile } from "../plan-file.js";
import type { Outcome, TaskFile } from "../types.js";
import type { PmTaskBaseline, StoredBaseline } from "./plan-sessions-types.js";
import type { PM_RULES } from "./rules.js";
import type { PmCheck } from "./turn-check-types.js";

export type PmMandate =
  "first" | "retry" | "escalated-first" | "escalated-retry";

/**
 * Which mode section of the PM prompt one turn renders; a stall turn that
 * also judges open concerns renders both.
 */
export type PmTurnMode =
  "derive" | "steer" | "stall" | "concerns" | "stall-concerns" | "plan-check";

/** Slugs running right now; only membership is read, so live dispatch state can back it. */
export type RunningSlugs = Pick<ReadonlySet<string>, "has">;

/**
 * One prompt rule the PM follows; `modes` narrows it to the turn modes that
 * render it, and an absent `modes` renders it on every turn.
 */
export interface PmRule {
  id: string;
  /** The rule as the PM prompt states it. */
  text: string;
  modes?: readonly PmTurnMode[];
}

/** An id of a rule in {@link PM_RULES}. */
export type PmRuleId = (typeof PM_RULES)[number]["id"];

/**
 * Whose plan and tasks one PM run owns: the goal's own plan, or one epic's.
 * A saga launches one PM per epic plus the top; depth 1 has the goal only.
 */
export type PmScope = { kind: "goal" } | { kind: "epic"; epic: string };

/** One attempted PM turn; the round is its 1-based position in the ladder. */
export interface PmRung {
  round: number;
  alias: string;
  model: string;
  failure: string;
}

/** A rung ended on infrastructure trouble the alias's own fallbacks could not cure. */
export type PmInfraStop = Extract<Stop, { kind: "infra" }>;

export type PmRun =
  | { status: "done"; outcome: Outcome; rungs: PmRung[] }
  /** An escalated rung stopped the ladder with a question for the architect. */
  | { status: "asked"; outcome: Outcome; rungs: PmRung[] }
  /**
   * The graph still raises findings the turn did not introduce; no rung can
   * fix them, so the ladder stops and the findings go to the architect.
   */
  | { status: "architect"; findings: string[]; rungs: PmRung[] }
  /** A rung ended on an infra stop; a stronger model would not cure it, so the ladder stops. */
  | { status: "infra"; stop: PmInfraStop; rungs: PmRung[] }
  /** Every tier failed both of its turns. */
  | { status: "exhausted"; rungs: PmRung[] };

/** The PM stage's result: the ladder's, or a config-only step's infra stop. */
export type PmFlowRun =
  PmRun | { status: "step-infra"; step: string; stop: PmInfraStop };

/** One entry of a steer turn's `steerRoutes`. */
export type SteerRouteEntry = NonNullable<Outcome["steerRoutes"]>[number];

/**
 * Which follow-up slugs a stall turn resumed; a cancel spends its slug
 * and a leave keeps it for the architect, as on a plan-check turn.
 */
export interface StallResult {
  continued: string[];
  left: string[];
}

/**
 * Validation of a stall turn's writes: `findings` are the hard graph
 * findings the turn still raises, and any such finding fails the rung;
 * `unjudged` lists the concerns the turn left unjudged, which defer to
 * the next concern turn; and `folded` lists the slugs of baseline items
 * excused as pre-existing (folded into the baseline) rather than
 * introduced by the turn, whose baseline revisions are refreshed on
 * acceptance.
 */
export interface StallTurnValidation {
  findings: string[];
  unjudged: { id: string; message: string }[];
  folded: readonly string[];
}

/** One rung's alias and the mandate it ran under. */
export interface PmRungStep {
  alias: string;
  mandate: PmMandate;
}

/** One plan and its bytes before a turn; an absent plan is restored by deleting it. */
export interface PlanSnapshot {
  plan: PlanFile;
  text: string;
  exists: boolean;
}

/** The plans and every task file as they stood before a turn. */
export interface TurnSnapshot {
  plans: PlanSnapshot[];
  tasks: Map<string, string>;
}

/** One PM turn's durable pre-turn snapshot key. */
export interface PendingTurnKey {
  iteration: number;
  round: number;
  scope: PmScope;
}

/** What a PM ladder takes once, before rung 1. */
export interface PmTurnSetup {
  snapshot: TurnSnapshot;
  /** Every plan on disk: the ownership snapshot a turn is rolled back against. */
  plansBefore: PlanSnapshot[];
  /** The plan(s) this PM owns: the goal plan, or one epic's plan. */
  scopePlans: PlanSnapshot[];
  scope: PmScope;
  planList: string;
  planDiff: string;
  /** The current derive iteration; its own baseline is the previous one on a re-derive. */
  iteration: number;
  /** That scope's compacted session, resumed when the target can. */
  priorSession?: SessionRef;
  /** This scope's snapshot paired with `priorSession` in the same stored file. */
  taskBaseline?: PmTaskBaseline;
  taskSnapshot: Map<string, string>;
  baseline: string[];
  baselineKeys: Set<string>;
  /** baseline this turn's plan diff was computed against; the write proof compares persisted files against it before the rung can be accepted or a new baseline stored. */
  bulletBaseline: StoredBaseline | null;
}

export interface PmTurnInput {
  round: number;
  /** The rung's post-turn check, written into the launch folder for self-validation. */
  check: PmCheck;
  mode: PmTurnMode;
  planList: string;
  /** A derive rung's plan diff; every route that has no plan baseline passes none. */
  planDiff?: string;
  tasks: TaskFile[];
  /** Slugs running right now, named in the brief so a fold-pending judgement is possible. */
  running?: RunningSlugs;
  repair: string;
  steers: string;
  /** One-line steer summaries with file paths, `none` when empty. */
  steersIndex: string;
  stalls: string;
  planChecks: string;
  concerns: string;
  /** The session this turn continues; a first derive turn resumes the last accepted one. */
  session?: SessionRef;
  /** True when a prior session existed but was declined before dispatch. */
  priorSessionDropped?: boolean;
  /** The task baseline matching the resumed session, when one is continued. */
  taskBaseline?: PmTaskBaseline;
  /** A derive rung compacts its ended session for the next derive to resume. */
  compact?: boolean;
  /**
   * The pre-turn snapshot, persisted durably before the turn runs so a
   * mid-turn death can roll back at restart. Absent turns run unguarded.
   */
  snapshot?: TurnSnapshot;
  /** A steer turn only: the live session handle, for injecting a late steer. */
  onLive?: (agents: LiveAgents) => void;
}

/** A steer batch grouped by the PM that routes it, goal first then epics in order. */
export interface SteerScopeGroup {
  scope: PmScope;
  steers: Steer[];
}

/**
 * Which follow-up slugs a plan-check turn resumed; a cancel spends its slug
 * and a leave keeps it for the architect. `architect` is the exit for a clean
 * turn the graph still contradicts: its routes are committed, and the findings
 * no rung introduced travel to the architect like the other PM ladders.
 */
export type PlanCheckPmResult =
  | { status: "routed"; continued: string[]; left: string[] }
  | {
      status: "architect";
      continued: string[];
      left: string[];
      findings: string[];
    }
  /** A rung ended on an infra stop; the writes are rolled back for the boundary. */
  | {
      status: "infra";
      continued: [];
      left: string[];
      /** The rung's outage stop, propagated by the caller. */
      stop: { cause: string; details?: string };
    }
  /** Every tier failed both of its turns; the boundary reads the attempts. */
  | { status: "exhausted"; continued: []; left: string[] };

/**
 * A steer turn's result. `architect` is the outlet for anything the PM cannot
 * decide: a claimed steer routed there, a graph finding no rung can derive
 * away, or a ladder that exhausted with no route at all. The boundary is the
 * only consumer of those, so the caller runs it before dispatch.
 */
export type SteerPmRun =
  | { status: "routed"; routes: NonNullable<Outcome["steerRoutes"]> }
  | {
      status: "architect";
      routes: NonNullable<Outcome["steerRoutes"]>;
      findings: string[];
    }
  | { status: "infra"; stop: PmInfraStop };

/**
 * A problem with a concern hold: `message` describes it. `unjudged` is true
 * only when the hold file is missing and no task cites the concern, so the
 * problem may be deferred; it is false for invalid-hold problems.
 */
export interface ConcernHoldProblem {
  message: string;
  unjudged: boolean;
}

/**
 * The forwarded concerns and open debts a turn carries. `owned` pairs each
 * owned debt with its slug and is capped at the batch size; the overflow is
 * counted in `remainder`.
 */
export interface ConcernBatch {
  concerns: ForwardedConcern[];
  debts: OpenDebt[];
  owned: { debt: OpenDebt; slug: string }[];
  remainder: number;
}
