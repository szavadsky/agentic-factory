/** The dispatch loop's public shapes: its result and options, the running and fault state. */

import type { AgentGate } from "./flow-types.js";
import type { Hold, Steer } from "./mailbox.js";
import type { LiveSteerSessions } from "./sessions.js";
import type { DrainController } from "./signals.js";
import type {
  Cause,
  KernelRuntime,
  State,
  StepRecord,
  TaskFile,
} from "./types.js";

/** A one-shot wake latch: dispatch waits for a task's slot release mid-flight. */
export interface SlotWake {
  wait(): Promise<void>;
  notify(): void;
}

/** Sleeps out a wait; a test injects a recorder or a fake clock instead of waiting. Races pass an AbortSignal the loser observes: the default sleep clears its timer on abort so it never holds the process. */
export type SleepFn = (
  ms: number,
  opts?: { signal?: AbortSignal },
) => Promise<void>;

/** One epic drain the iteration set: the epic and the first cause it kept. */
export interface DrainedEpic {
  epic: string;
  cause: Cause;
}

export interface DispatchResult {
  reason:
    | "boundary"
    | "drained"
    | "stop-file"
    | "promote"
    | "terminal"
    | "infra"
    | "cancelled";
  cause?: Cause;
  /** At least one infra fault is outage-class and worth wait-and-retry; absent (a kernel error, not per-slug faults) means the launch does not wait. */
  infraOutage?: boolean;
  /** Per-epic drains set this iteration, sorted by epic; absent when none. */
  drainedEpics?: DrainedEpic[];
  /** Completed agent turns in this iteration. */
  turns: number;
  /** Started task turns in this iteration. */
  taskTurnsStarted: number;
  /** The latest plancheck verdict of the pass, if any. */
  planCheck?: "progress" | "architect";
  allReadyHeld: boolean;
}

export interface DispatchOptions {
  iteration?: number;
  /**
   * The inbox steer ids the boundary's read covered. Anything else present at
   * dispatch start was dropped after that read, and the architect never saw
   * it, so it gets a PM steer turn here.
   */
  seenSteers?: string[];
  /**
   * The launch's drain controller. A first signal drains through the same
   * channel as an iteration limit: unstarted tasks are refused while started
   * ones finish their flow.
   */
  signals?: DrainController;
  /**
   * Sleeps out a transient fault's backoff before it is re-dispatched. Tests
   * inject a recorder instead of waiting.
   */
  sleep?: SleepFn;
  /** Launch start epoch ms, for launch-level wall bounds. */
  launchStartedAt?: number;
  /** Record sequence watermark at launch start, for launch-level spend/use bounds. */
  launchSeqAfter?: number;
  /**
   * The per-epic architect-iteration bound: a parallel consult spends one unit
   * when it starts, and a re-drain spends the epic's next unit.
   */
  consultBound: {
    hasUnit: (epic: string) => boolean;
    spend: (epic: string) => void;
  };
  /**
   * The inbox watch's timer cadence, in milliseconds; defaults to
   * `STEER_WATCH_TICK_MS`. Its stable window is the run's
   * `limits.steerDebounceSeconds`, so a test shortens the wait from its run
   * config.
   */
  steerWatchTickMs?: number;
  /**
   * Wall-clock seam; defaults to `Date.now`. A test replaces it with a fake
   * clock and advances it through `sleep`, so a debounce window passes in
   * virtual time.
   */
  now?: () => number;
  /** Observes each completed inbox-watch tick (scan, due count, announce). */
  onSteerWatchTick?: (tick: SteerWatchTick) => void;
}

interface Running {
  promise: Promise<void>;
  agent: boolean;
  newStarted?: boolean;
  countedTurn?: boolean;
}

export interface InfraFault {
  cause: string;
  retries: number;
  /** The backoff elapsed: the slug is dispatchable again this iteration. */
  due: boolean;
  retry: boolean;
}

/** Holds still in force: the goal-wide hold name and the slugs held. */
export interface ActiveHolds {
  /** Task slug -> the hold's owner as the boundary names it (`s1`, `concern c-…`). */
  slugs: Map<string, string>;
  /** The steer holding the whole goal, when one does. */
  goal?: string;
  /** Concern ids whose goal hold gates the development lane; never a steer drain. */
  gates: ReadonlySet<string>;
}

export interface DispatchState {
  runtime: KernelRuntime;
  opts: DispatchOptions;
  iteration: number;
  taskTurnsStarted: number;
  planCheckVerdict?: "progress" | "architect";
  planCheckFindings: string[];
  running: Map<string, Running>;
  /** Wakes the dispatcher when an action releases a held slot mid-flight. */
  slotWake?: SlotWake;
  /** Dispatch closes it when an agent turn releases and reopens after the steer poll. */
  agentGate?: AgentGate;
  started: Set<string>;
  infra: Map<string, InfraFault>;
  /**
   * Slugs whose kernel exception already spent this launch's one infra-agent
   * consult. A repeat throw for such a slug stops resumably instead of
   * consulting again: no recursion, no second turn.
   */
  infraConsultedSlugs: Set<string>;
  cancelled: boolean;
  drain?: Cause;
  /** Per-epic drains keyed by `TaskFile.epic`; empty unless the parallel-flow flag is on. */
  epicDrains: Map<string, Cause>;
  /** Epics with a live parallel consult this iteration; a second trigger is dropped (single flight). */
  epicConsultsInFlight: Set<string>;
  /** Epic consult baselines by epic. */
  epicFlights?: Map<string, ReadonlyMap<string, string>>;
  /**
   * Steers an epic consult left unanswered. They stay in the inbox, but for
   * the rest of this dispatch they neither drain an epic again nor take a PM
   * steer turn: the next boundary presents them and expires their holds.
   */
  boundarySteers: Set<string>;
  seenSteers: Set<string>;
  /** The unmarked concern/debt ids the debounced concern trigger is timing, and when that exact set was first seen. */
  concernWindow?: { ids: ReadonlySet<string>; since: number };
  /** The one boundary PM turn (concern or steer) tracked in the background; never two at once. */
  pmTurn?: PmTurnHandle;
  holds: Hold[];
  /** The running PM turn a due steer is injected into instead of a new turn. */
  liveSteers: LiveSteerSessions;
  sleep: SleepFn;
  /** Wall-clock seam; defaults to `Date.now`, replaced by tests with a fake clock. */
  now: () => number;
  /** Launch start epoch ms, for launch-level wall bounds. */
  launchStartedAt: number;
  /** Record sequence watermark at launch start, for launch-level spend/use bounds. */
  launchSeqAfter: number;
  /** The iteration's dollar brake, if configured. */
  usdLimit?: number;
  /** Non-empty error when the kernel's `dev-pipeline` failed or lacked an outcome; never set when the pipeline could not start (that concern is advisory). */
  cicdPipelineFailed?: string;
}

/** An inbox batch's debounce standing: how much pends and how long until it is due. */
export interface SteerBatch {
  /** Unclaimed inbox steers waiting on the debounce. */
  pending: number;
  /** Milliseconds until the newest pending content has held; 0 when due or nothing pends. */
  waitMs: number;
}

/** One completed inbox-watch tick: when it started, its clock reading, and outcome. */
export interface SteerWatchTick {
  /** Monotonic `performance.now()` timestamp recorded just before scanning the inbox. */
  startedAt: number;
  /** Value returned by the watch's `now` clock when evaluating due steers. */
  now: number;
  scanned: number;
  due: number;
  announced: boolean;
  /** Ids of steers announced during this tick (empty when only a scan error woke the loop). */
  announcedIds: readonly string[];
}

/** The urgent steers of one scan: the goal-wide one that wins, else each epic's. */
export interface UrgentSteers {
  goal?: string;
  epics: ReadonlyArray<{ id: string; epic: string }>;
}

/** One tracked background boundary PM turn: its kind, completion, and captured error. */
export interface PmTurnHandle {
  kind: "concern" | "steer";
  /** Settles after the turn and its holds reload; never rejects. */
  done: Promise<void>;
  /** The poll or stop error to surface once settled. */
  error?: string;
  /** Task texts at flight start; admission dispatches only briefs equal to it while the turn is in flight. */
  committedTasks?: ReadonlyMap<string, string>;
  /** True once done has resolved and error is readable. */
  settled: boolean;
}

/** Which boundary trigger owns the tracked PM turn. */
export type PmTurnKind = PmTurnHandle["kind"];

/**
 * The fence a flight in progress holds over admission: every live flight's
 * committed task texts, the current on-disk texts beside them, and the slugs
 * and goal-wide scope that live holds currently withhold as tentatively
 * blocked until the flight settles.
 */
export interface FlightFence {
  /** Committed task texts of every live flight; admission dispatches only briefs equal to them while a flight is in progress. */
  baselines: readonly ReadonlyMap<string, string>[];
  /** Current on-disk task texts, when the flight tracks them separately from the baselines. */
  liveTexts?: ReadonlyMap<string, string>;
  /** Slugs that live holds withhold, tentatively blocked. */
  tentativeBlocked?: ReadonlySet<string>;
  /** True while a tentative goal-wide hold stands. */
  tentativeGoalGate: boolean;
}

/** An inbox claim result: the holds in force and its fault. */
export interface SteerPoll {
  hold: ActiveHolds;
  /** An inbox read failed: the iteration ends as an infra stop. */
  error?: string;
  /** The urgent steers that drain the goal or, per epic, only their epic. */
  urgent?: UrgentSteers;
  /** The batch is inside its debounce window; the loop waits this long before the next pass. */
  heldMs?: number;
}

/** A concern claim result: whether a turn ran, its pending debounce standing, and its fault. */
export interface ConcernPoll {
  /** A turn ran or started. */
  ran: boolean;
  /** A background turn started and admission continues beside it. */
  pending?: boolean;
  /** Milliseconds until the pending set debounce holds; the caller waits it out like a steer batch */
  heldMs?: number;
  /** The holds reload after the turn failed: the iteration ends as an infra stop */
  error?: string;
}

/** One loop pass's poll standing: the steer poll result and the re-read view it judged. */
export interface PollStage {
  polled: SteerPoll;
  records: StepRecord[];
  turnsUsed: number;
  tasks: TaskFile[];
  snapshot: State;
}

export interface SteerWatchOptions {
  /** Timer cadence; defaults to `STEER_WATCH_TICK_MS`. */
  tickMs?: number;
  /** Stable-window before an announcement; defaults to `STEER_DEBOUNCE_MS`. */
  debounceMs?: number;
  /** Wall-clock seam; defaults to `Date.now`. A test replaces it with a fake clock. */
  now?: () => number;
  /**
   * Tries to hand a due steer to the live session before waking the loop. True
   * means the running turn took it; false (or absent) leaves it for the loop's
   * own PM turn, which is the queue path.
   */
  deliver?: (steer: Steer) => Promise<boolean>;
  /** Invoked after each tick completes its scan, evaluation, and delivery. */
  onTick?: (tick: SteerWatchTick) => void;
}

export interface SteerWatch {
  /**
   * Resolves on the next announcement, or at once when one is still pending.
   * One wait at a time: each pass re-arms it after `take`.
   */
  wake(): Promise<void>;
  /**
   * Consumes the pending wake for this pass and returns a scan failure since
   * the last call. `pollSteers` calls it once per pass; a failed scan ends the
   * iteration as an infra stop instead of vanishing inside the timer.
   */
  take(): string | undefined;
  /**
   * Reports the batch's debounce standing against the same clocks the watch
   * tick uses; the poll gates its claims on it.
   */
  batch(steers: readonly Steer[]): SteerBatch;
  /** Stops the timer; a dispatch that ends must not leave it running. */
  stop(): void;
}
