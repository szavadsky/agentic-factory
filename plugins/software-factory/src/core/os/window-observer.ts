/**
 * The shared window observer (item 25): brackets a run with control rounds
 * — a shown-and-closed console and a tab opened and closed in a dedicated
 * Windows Terminal window, before and after — then drains and classifies
 * every other sighting against the run's tree pids. A missing Terminal, a
 * missed control, a capture error or an unresolved sighting makes the
 * report invalid; the measurement code routes an invalid report to infra.
 */

import type {
  DedicatedWindow,
  RawWindowEvent,
  RawWindowLoss,
  SeededConsole,
  SeededTab,
  WindowControlCounts,
  WindowControlRound,
  WindowGap,
  WindowLossRecord,
  WindowObserver,
  WindowObserverReport,
  WindowObserverSource,
  WindowObserverTimings,
  WindowPhase,
  WindowSighting,
  WindowSightingKind,
  WindowSourceStart,
} from "./window-observer-types.js";
import { surfaceKind } from "./window-surfaces.js";
import { createWindowsWindowObserverSource } from "./windows-window-observer.js";

const DEFAULT_TIMINGS: WindowObserverTimings = {
  controlWaitMs: 5_000,
  drainQuietMs: 200,
  drainTimeoutMs: 5_000,
};

function gapMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** The sighting kind a live snapshot proves. */
function sightingKind(event: RawWindowEvent): WindowSightingKind {
  return surfaceKind(event.className, event.ownerHwnd) ?? "window";
}

function compareSeq(a: WindowSighting, b: WindowSighting): number {
  return a.seq - b.seq;
}

/** One bracketed observation over one source. */
class WindowObservation implements WindowObserver {
  private readonly sightings: WindowSighting[] = [];
  private readonly losses: (RawWindowLoss & { phase: WindowPhase })[] = [];
  private readonly gaps: WindowGap[] = [];
  private readonly controls: Record<WindowControlRound, WindowControlCounts> = {
    before: { console: 0, tab: 0 },
    after: { console: 0, tab: 0 },
  };
  private readonly timings: WindowObserverTimings;
  private readonly baselineHwnds = new Set<string>();
  private readonly baselinePids = new Set<number>();
  private phase: WindowPhase = "setup";
  private dedicated: DedicatedWindow | undefined;
  private armed = false;
  private captureUnavailable = false;
  private finished: Promise<WindowObserverReport> | undefined;

  constructor(
    private readonly source: WindowObserverSource,
    timings?: Partial<WindowObserverTimings>,
  ) {
    this.timings = { ...DEFAULT_TIMINGS, ...timings };
  }

  private onEvent(event: RawWindowEvent): void {
    this.sightings.push({
      seq: this.sightings.length,
      kind: sightingKind(event),
      hwnd: event.hwnd,
      pid: event.pid,
      className: event.className,
      title: event.title,
      ownerHwnd: event.ownerHwnd,
      visible: event.visible,
      phase: this.phase,
      atMs: event.atMs,
    });
  }

  private onLoss(loss: RawWindowLoss): void {
    this.losses.push({ ...loss, phase: this.phase });
  }

  /** Pumps the source queue until `found` holds or the wait runs out. */
  private async waitFor(found: () => boolean): Promise<boolean> {
    const deadline = Date.now() + this.timings.controlWaitMs;
    for (;;) {
      this.source.pump();
      if (found()) return true;
      if (Date.now() >= deadline) return false;
      await Bun.sleep(10);
    }
  }

  /** Tags every sighting of `hwnd` as this round's control and counts it. */
  private registerControl(
    round: WindowControlRound,
    kind: keyof WindowControlCounts,
    hwnd: string,
  ): void {
    for (const sighting of this.sightings) {
      if (sighting.hwnd === hwnd) sighting.control = { round, kind };
    }
    this.controls[round][kind] += 1;
  }

  private async seedConsoleControl(round: WindowControlRound): Promise<void> {
    let seeded: SeededConsole;
    try {
      seeded = await this.source.seedConsole("show");
    } catch (err) {
      this.gaps.push({
        kind: "control-seed-failed",
        detail: `${round} console seed failed: ${gapMessage(err)}`,
      });
      return;
    }
    const found = await this.waitFor(() =>
      this.sightings.some((sighting) => sighting.hwnd === seeded.hwnd),
    );
    if (found) this.registerControl(round, "console", seeded.hwnd);
  }

  private async seedTabControl(round: WindowControlRound): Promise<void> {
    if (this.dedicated === undefined) return; // arming already recorded why
    const title = `wo-tab-${round}-${Date.now().toString(36)}`;
    let seeded: SeededTab;
    try {
      seeded = await this.source.seedTab(this.dedicated, title);
    } catch (err) {
      this.gaps.push({
        kind: "control-seed-failed",
        detail: `${round} tab seed failed: ${gapMessage(err)}`,
      });
      return;
    }
    if (!seeded.closed) {
      this.gaps.push({
        kind: "tab-not-closed",
        detail: `${round} tab ${title} was still open when the seed gave up waiting`,
      });
    }
    const hwnd = seeded.hwnd;
    if (hwnd === undefined) return; // the finish pass records the miss
    const found = await this.waitFor(() =>
      this.sightings.some((sighting) => sighting.hwnd === hwnd),
    );
    if (found) this.registerControl(round, "tab", hwnd);
  }

  private async drain(): Promise<void> {
    const deadline = Date.now() + this.timings.drainTimeoutMs;
    let lastCount = -1;
    let quietSince = Date.now();
    for (;;) {
      this.source.pump();
      const count = this.sightings.length + this.losses.length;
      if (count !== lastCount) {
        lastCount = count;
        quietSince = Date.now();
      }
      if (Date.now() - quietSince >= this.timings.drainQuietMs) return;
      if (Date.now() >= deadline) {
        this.gaps.push({
          kind: "drain-timeout",
          detail: `event queue still producing events after ${this.timings.drainTimeoutMs}ms`,
        });
        return;
      }
      await Bun.sleep(10);
    }
  }

  /** Whether a sighting is evidenced as activity of a process that predates the run. */
  private isBaseline(sighting: WindowSighting): boolean {
    return (
      this.baselineHwnds.has(sighting.hwnd) ||
      (sighting.pid !== undefined && this.baselinePids.has(sighting.pid))
    );
  }

  private isBaselineOwner(ownerHwnd: string | undefined): boolean {
    return ownerHwnd !== undefined && this.baselineHwnds.has(ownerHwnd);
  }

  private classify(
    treePids: ReadonlySet<number>,
  ): Pick<WindowObserverReport, "tree" | "unrelated" | "unknown"> {
    const treeTabOwners = new Set(
      this.sightings
        .filter(
          (sighting) =>
            sighting.kind === "tab" &&
            sighting.pid !== undefined &&
            treePids.has(sighting.pid),
        )
        .map((sighting) => sighting.ownerHwnd)
        .filter((owner): owner is string => owner !== undefined),
    );
    const candidates = this.sightings.filter(
      (sighting) =>
        sighting.phase !== "setup" &&
        sighting.control === undefined &&
        sighting.hwnd !== this.dedicated?.hwnd &&
        sighting.ownerHwnd !== this.dedicated?.hwnd,
    );
    const tree: WindowSighting[] = [];
    const unrelated: WindowSighting[] = [];
    const unknown: WindowSighting[] = [];
    for (const sighting of candidates) {
      if (sighting.kind === "tab") {
        this.pushTab(sighting, tree, unrelated, unknown, treePids);
      } else if (
        sighting.kind === "terminal-window" &&
        treeTabOwners.has(sighting.hwnd)
      ) {
        tree.push(sighting);
      } else {
        this.pushOwned(sighting, tree, unrelated, unknown, treePids);
      }
    }
    return {
      tree: tree.sort(compareSeq),
      unrelated: unrelated.sort(compareSeq),
      unknown: unknown.sort(compareSeq),
    };
  }

  /** A tab's pid is the shell's; an unresolved shell still attributes via its baseline owner. */
  private pushTab(
    sighting: WindowSighting,
    tree: WindowSighting[],
    unrelated: WindowSighting[],
    unknown: WindowSighting[],
    treePids: ReadonlySet<number>,
  ): void {
    if (sighting.pid !== undefined && treePids.has(sighting.pid)) {
      tree.push(sighting);
    } else if (
      this.isBaselineOwner(sighting.ownerHwnd) ||
      this.isBaseline(sighting)
    ) {
      unrelated.push(sighting);
    } else {
      unknown.push(sighting);
    }
  }

  private pushOwned(
    sighting: WindowSighting,
    tree: WindowSighting[],
    unrelated: WindowSighting[],
    unknown: WindowSighting[],
    treePids: ReadonlySet<number>,
  ): void {
    if (sighting.pid !== undefined && treePids.has(sighting.pid)) {
      tree.push(sighting);
    } else if (this.isBaseline(sighting)) {
      unrelated.push(sighting);
    } else {
      unknown.push(sighting);
    }
  }

  private resolveLosses(): WindowLossRecord[] {
    return this.losses.map((loss) => {
      const resolution =
        loss.pid !== undefined && this.baselinePids.has(loss.pid)
          ? "unrelated"
          : "unresolved";
      if (resolution === "unresolved") {
        let detail = `${loss.kind} hwnd=${loss.hwnd}`;
        if (loss.pid !== undefined) detail += ` pid=${loss.pid}`;
        if (loss.className !== undefined) detail += ` class=${loss.className}`;
        this.gaps.push({ kind: "window-event-lost", detail });
      }
      return { ...loss, resolution };
    });
  }

  private recordMissedControls(): void {
    for (const round of ["before", "after"] as const) {
      if (this.controls[round].console === 0) {
        this.gaps.push({
          kind: "missed-console-control",
          detail: `${round} round registered no console control`,
        });
      }
      if (this.controls[round].tab === 0) {
        this.gaps.push({
          kind: "missed-tab-control",
          detail: `${round} round registered no tab control`,
        });
      }
    }
  }

  async arm(): Promise<{ dedicated?: DedicatedWindow }> {
    let start: WindowSourceStart;
    try {
      start = await this.source.start(
        (event) => this.onEvent(event),
        (loss) => this.onLoss(loss),
      );
    } catch (err) {
      this.gaps.push({ kind: "hook-failed", detail: gapMessage(err) });
      this.armed = true;
      this.captureUnavailable = true;
      return {};
    }
    this.gaps.push(...start.gaps);
    this.captureUnavailable = start.gaps.some(
      (gap) =>
        gap.kind === "unsupported-platform" || gap.kind === "hook-failed",
    );
    for (const window of start.baseline) {
      this.baselineHwnds.add(window.hwnd);
      if (window.pid !== undefined) this.baselinePids.add(window.pid);
    }
    this.dedicated = start.dedicated;
    this.armed = true;
    this.phase = "setup";
    return { dedicated: this.dedicated };
  }

  async runControlRound(round: WindowControlRound): Promise<void> {
    if (this.captureUnavailable) return;
    this.phase = round;
    await this.seedConsoleControl(round);
    await this.seedTabControl(round);
  }

  beginRun(): void {
    this.phase = "run";
  }

  finish(treePids: ReadonlySet<number>): Promise<WindowObserverReport> {
    this.finished ??= this.complete(treePids);
    return this.finished;
  }

  private async complete(
    treePids: ReadonlySet<number>,
  ): Promise<WindowObserverReport> {
    this.phase = "done";
    await this.drain();
    if (this.dedicated !== undefined) {
      const closed = await this.source.closeDedicated(this.dedicated);
      if (!closed) {
        this.gaps.push({
          kind: "dedicated-close-failed",
          detail: `dedicated Terminal window ${this.dedicated.hwnd} survived the close`,
        });
      }
    }
    await this.source.stop();
    for (const message of this.source.errors()) {
      this.gaps.push({ kind: "pump-error", detail: message });
    }
    const lost = this.resolveLosses();
    this.recordMissedControls();
    const buckets = this.classify(treePids);
    if (buckets.unknown.length > 0) {
      this.gaps.push({
        kind: "unknown-ownership",
        detail: `${buckets.unknown.length} sighting(s) with unresolved ownership`,
      });
    }
    return {
      valid: this.gaps.length === 0,
      gaps: this.gaps,
      controls: this.controls,
      tree: buckets.tree,
      unrelated: buckets.unrelated,
      unknown: buckets.unknown,
      lost,
      sightings: this.sightings,
      dedicated: this.dedicated,
    };
  }

  async dispose(): Promise<void> {
    if (this.finished !== undefined || !this.armed) return;
    if (this.dedicated !== undefined) {
      await this.source.closeDedicated(this.dedicated);
    }
    await this.source.stop();
  }
}

/** The shared window observer over `source` (the native Windows source by default). */
export function createWindowObserver(
  source: WindowObserverSource = createWindowsWindowObserverSource(),
  timings?: Partial<WindowObserverTimings>,
): WindowObserver {
  return new WindowObservation(source, timings);
}
