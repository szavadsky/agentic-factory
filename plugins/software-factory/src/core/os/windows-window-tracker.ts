/**
 * The pure accounting behind the native window-observer source: hook events
 * plus the snapshot taken at dispatch time in, observed sightings and lost
 * snapshots out. Extracted from the FFI source so the rapid-churn cases are
 * unit-testable without a live desktop.
 *
 * A lost snapshot never proves invisibility: a CREATE or SHOW whose window
 * died before its snapshot is a loss, not a non-event. A pending (created
 * hidden) surface that is destroyed with no SHOW dispatched before its
 * DESTROY is the one disappearance accounted as never visible — the CREATE
 * snapshot positively showed it hidden, and hook dispatch is in occurrence
 * order, so a SHOW before the DESTROY would have been dispatched (and itself
 * emitted or lost) first. Any other disappearance stays unresolved.
 */

import type { WindowLossKind } from "./window-observer-types.js";
import { isConsoleSurface, TERMINAL_WINDOW_CLASS } from "./window-surfaces.js";
import { hwndText } from "./windows-window-api.js";
import type { WindowInfo, WindowTrackerSink } from "./windows-window-types.js";

interface PendingWindow {
  hwnd: bigint;
  /** Latest positive hidden snapshot; the evidence a later loss carries. */
  info: WindowInfo;
  /** A poll snapshot found the window gone; its DESTROY has not dispatched yet. */
  gone: boolean;
}

/** Per-hwnd episode state over one armed hook. */
export class WindowsWindowTracker {
  private readonly emitted = new Set<string>();
  private readonly pending = new Map<string, PendingWindow>();
  /** Hwnds with a recorded loss in the current episode; cleared on DESTROY. */
  private readonly lostEpisodes = new Set<string>();

  constructor(private readonly sink: WindowTrackerSink) {}

  onCreate(hwnd: bigint, info: WindowInfo | undefined): void {
    const key = hwndText(hwnd);
    if (info === undefined) {
      this.recordLoss("vanished-create", key, undefined);
      return;
    }
    if (info.visible) {
      this.emitOnce(info);
    } else if (
      !this.emitted.has(key) &&
      (isConsoleSurface(info.className) ||
        info.className === TERMINAL_WINDOW_CLASS)
    ) {
      this.pending.set(key, { hwnd, info, gone: false });
    }
  }

  onShow(hwnd: bigint, info: WindowInfo | undefined): void {
    const key = hwndText(hwnd);
    if (info === undefined) {
      // Already observed: the sighting stands, the late death loses nothing.
      if (!this.emitted.has(key)) {
        this.recordLoss("vanished-show", key, this.pending.get(key)?.info);
      }
      return;
    }
    // Owned or not, a SHOW snapshot is an observed sighting; dedupe handles
    // the CREATE-visible-then-SHOW sequence and tabs (owned surfaces).
    this.emitOnce(info);
  }

  onDestroy(hwnd: bigint): void {
    const key = hwndText(hwnd);
    // A pending window reaching DESTROY with no earlier emitted/lost SHOW
    // was positively snapshotted hidden and never dispatched a SHOW: it is
    // accounted as never visible, so no loss is recorded for it here.
    this.pending.delete(key);
    this.emitted.delete(key);
    this.lostEpisodes.delete(key);
  }

  /** Polls each pending surface once; `snapshotOf` may throw (the pump owns that). */
  resolvePending(snapshotOf: (hwnd: bigint) => WindowInfo | undefined): void {
    for (const pending of [...this.pending.values()]) {
      if (pending.gone) continue;
      const info = snapshotOf(pending.hwnd);
      if (info === undefined) {
        // Gone before its DESTROY dispatched; finish() accounts it if the
        // DESTROY never arrives.
        pending.gone = true;
      } else if (info.visible) {
        this.emitOnce(info);
      } else {
        pending.info = info;
      }
    }
  }

  /**
   * Capture is ending: a pending surface that vanished without its DESTROY
   * dispatching is unresolved. One still positively hidden at the last poll
   * is not a loss — it was observed hidden and no SHOW dispatched for it.
   */
  finish(): void {
    for (const [key, pending] of this.pending) {
      if (pending.gone) {
        this.recordLoss("pending-disappeared", key, pending.info);
      }
    }
    this.pending.clear();
    this.emitted.clear();
    this.lostEpisodes.clear();
  }

  private emitOnce(info: WindowInfo): void {
    this.pending.delete(info.hwndText);
    if (this.emitted.has(info.hwndText)) return;
    this.emitted.add(info.hwndText);
    this.lostEpisodes.delete(info.hwndText);
    this.sink.emit(info);
  }

  private recordLoss(
    kind: WindowLossKind,
    hwnd: string,
    evidence: WindowInfo | undefined,
  ): void {
    if (this.lostEpisodes.has(hwnd)) return;
    this.lostEpisodes.add(hwnd);
    this.sink.lost({
      kind,
      hwnd,
      pid: evidence?.pid,
      className: evidence?.className,
      title: evidence?.title,
      ownerHwnd: evidence?.ownerHwnd,
      atMs: Date.now(),
    });
  }
}
