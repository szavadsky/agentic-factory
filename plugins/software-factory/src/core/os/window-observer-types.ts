/**
 * The shared window observer's public shapes (item 25): it brackets a run
 * with control rounds — a shown-and-closed console and a tab opened and
 * closed in a dedicated Windows Terminal window, before and after — and
 * reports every other window sighting classified by ownership.
 * `windows-window-observer.ts` is the native source; tests inject fakes.
 */

/** Where in the bracketed run a sighting was captured. */
export type WindowPhase = "setup" | "before" | "run" | "after" | "done";

/** What a sighting's window is: a console surface, a Terminal window, a tab's console surface inside a Terminal window, or any other top-level window. */
export type WindowSightingKind =
  | "console"
  | "terminal-window"
  | "tab"
  | "window";

/** One control round: `before` spawn or `after` cleanup. */
export type WindowControlRound = "before" | "after";

/** The two control kinds a round seeds and registers separately. */
export type WindowControlKind = "console" | "tab";

/** Which seeded control a sighting was identified as, when it was one. */
export interface WindowControlRef {
  round: WindowControlRound;
  kind: WindowControlKind;
}

/** One window sighting, snapshotted when it became visible (dead windows are not reported). */
export interface WindowSighting {
  seq: number;
  kind: WindowSightingKind;
  hwnd: string;
  pid?: number;
  className: string;
  title: string;
  /** The owning window for a tab's console surface (its Terminal window). */
  ownerHwnd?: string;
  visible: boolean;
  phase: WindowPhase;
  atMs: number;
  control?: WindowControlRef;
}

/** A window that already existed when capture was armed. */
export interface BaselineWindow {
  hwnd: string;
  pid?: number;
  className: string;
  visible: boolean;
}

/** Why a measurement is invalid; any gap routes the measurement to infra. */
export type WindowGapKind =
  | "unsupported-platform"
  | "hook-failed"
  | "pump-error"
  | "wt-missing"
  | "dedicated-window-missing"
  | "dedicated-pane-missing"
  | "dedicated-close-failed"
  | "control-seed-failed"
  | "missed-console-control"
  | "missed-tab-control"
  | "tab-not-closed"
  | "unknown-ownership"
  | "drain-timeout"
  | "window-event-lost";

export interface WindowGap {
  kind: WindowGapKind;
  detail: string;
}

/** How a window was lost before a visible snapshot of it could be taken. */
export type WindowLossKind =
  | "vanished-create"
  | "vanished-show"
  | "pending-disappeared";

/**
 * A window whose snapshot was lost (it vanished before one could be taken).
 * The fields present are only the evidence actually captured; an absent
 * field proves nothing about the window.
 */
export interface RawWindowLoss {
  kind: WindowLossKind;
  hwnd: string;
  pid?: number;
  className?: string;
  title?: string;
  ownerHwnd?: string;
  atMs: number;
}

/**
 * A lost window, classified. It is `unrelated` only when a captured pid
 * predates the run; otherwise it stays `unresolved`.
 */
export interface WindowLossRecord extends RawWindowLoss {
  phase: WindowPhase;
  resolution: "unrelated" | "unresolved";
}

/** Registered controls of one round, counted per kind. */
export interface WindowControlCounts {
  console: number;
  tab: number;
}

/** The dedicated Terminal window the tab controls open and close in. */
export interface DedicatedWindow {
  hwnd: string;
  pid: number;
  /** The `wt -w` window id the dedicated window was created under. */
  windowId: string;
}

/**
 * The bracketed measurement's verdict. `valid` says the capture itself can
 * be trusted (hook armed, both control rounds registered, no gaps, no
 * unresolved sightings, and no unresolved losses); a valid report can
 * still carry `tree` sightings, which are the run's finding, not a
 * capture failure.
 */
export interface WindowObserverReport {
  valid: boolean;
  gaps: WindowGap[];
  controls: Record<WindowControlRound, WindowControlCounts>;
  /** Sightings owned by the run's tree (excluded controls never land here). */
  tree: WindowSighting[];
  /** Sightings evidenced as an already-running process outside the tree. */
  unrelated: WindowSighting[];
  /** Sightings whose ownership could not be resolved; always a gap. */
  unknown: WindowSighting[];
  /**
   * Windows lost before a snapshot could be taken; unresolved losses carry
   * a `window-event-lost` gap, unrelated ones do not invalidate the report.
   */
  lost: WindowLossRecord[];
  /** Every recorded sighting, controls included. */
  sightings: WindowSighting[];
  dedicated?: DedicatedWindow;
}

/** One raw source event, snapshotted when the window became visible. */
export interface RawWindowEvent {
  hwnd: string;
  pid?: number;
  className: string;
  title: string;
  ownerHwnd?: string;
  visible: boolean;
  atMs: number;
}

/** A seeded console's identity, as the seed itself reported it. */
export interface SeededConsole {
  pid: number;
  hwnd: string;
}

/** A seeded tab: the surface it opened, and whether it closed again. */
export interface SeededTab {
  hwnd?: string;
  closed: boolean;
}

/** The dedicated-window outcome of arming a source. */
export interface WindowSourceStart {
  dedicated?: DedicatedWindow;
  /** Every top-level window that existed before the dedicated window was created. */
  baseline: BaselineWindow[];
  gaps: WindowGap[];
}

/**
 * The host surface the observer logic runs over. The native implementation
 * installs a `SetWinEventHook` create/show hook and pumps its queue, owns
 * the dedicated Terminal window, and seeds the controls by spawning real
 * console and tab activity. Snapshot losses are reported through `onLoss`,
 * never dropped. Tests inject a fake with scripted events.
 */
export interface WindowObserverSource {
  /** Arms capture and creates the dedicated window; never throws for a missing Terminal (a gap instead). */
  start(
    onEvent: (event: RawWindowEvent) => void,
    onLoss: (loss: RawWindowLoss) => void,
  ): Promise<WindowSourceStart>;
  /** Shows a console and closes it shortly after it becomes visible, reporting its pid and window; `hidden` allocates one that is never shown. */
  seedConsole(mode: "show" | "hidden"): Promise<SeededConsole>;
  /** Opens a tab titled `title` in the dedicated window and waits for it to close. */
  seedTab(dedicated: DedicatedWindow, title: string): Promise<SeededTab>;
  /** Dispatches queued hook events and resolves windows whose visibility changed. */
  pump(): void;
  /** Runtime capture errors collected since start; each becomes a pump-error gap. */
  errors(): string[];
  /** Closes the dedicated window; false when it is still there afterwards. */
  closeDedicated(dedicated: DedicatedWindow): Promise<boolean>;
  /** Unhooks and releases every resource. */
  stop(): Promise<void>;
}

/** The bracketed observer the measurement code drives. */
export interface WindowObserverHandle {
  /** The dedicated window, when arming created one. */
  dedicated?: DedicatedWindow;
}

/** The observer: arm before spawn, bracket with control rounds, drain after exit. */
export interface WindowObserver {
  /** Installs capture and creates the dedicated Terminal window. */
  arm(): Promise<WindowObserverHandle>;
  /** Seeds and registers one round's console and tab controls. */
  runControlRound(round: WindowControlRound): Promise<void>;
  /** Marks the run itself; untagged sightings from here on are the run's. */
  beginRun(): void;
  /**
   * Drains queued events, closes the dedicated window, unhooks, and
   * classifies the sightings against `treePids` (every pid the run's tree
   * ever had, so a leak whose process already exited still attributes).
   */
  finish(treePids: ReadonlySet<number>): Promise<WindowObserverReport>;
  /** Releases the source without a report; a finished observer needs nothing. */
  dispose(): Promise<void>;
}

/** The waits the bracketed observer uses; tests shorten them. */
export interface WindowObserverTimings {
  controlWaitMs: number;
  drainQuietMs: number;
  drainTimeoutMs: number;
}
