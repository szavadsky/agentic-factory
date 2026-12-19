import { describe, expect, it } from "bun:test";
import { createWindowObserver } from "../../src/core/os/window-observer.js";
import type {
  DedicatedWindow,
  RawWindowEvent,
  RawWindowLoss,
  SeededConsole,
  SeededTab,
  WindowObserverSource,
  WindowSourceStart,
} from "../../src/core/os/window-observer-types.js";
import { WindowsWindowTracker } from "../../src/core/os/windows-window-tracker.js";
import type { WindowInfo } from "../../src/core/os/windows-window-types.js";

function info(partial: Partial<WindowInfo> & { hwnd: bigint }): WindowInfo {
  return {
    hwndText: `0x${partial.hwnd.toString(16)}`,
    className: "",
    title: "",
    visible: true,
    ...partial,
  };
}

describe("windows window tracker (rapid churn accounting)", () => {
  it("records a vanished CREATE as a loss once per hwnd episode, even when its SHOW also vanishes", () => {
    const emitted: WindowInfo[] = [];
    const lost: RawWindowLoss[] = [];
    const tracker = new WindowsWindowTracker({
      emit: (seen) => emitted.push(seen),
      lost: (loss) => lost.push(loss),
    });

    tracker.onCreate(0x10n, undefined);
    tracker.onShow(0x10n, undefined);
    tracker.onDestroy(0x10n);
    // A reused handle is a new episode and must be accounted again.
    tracker.onCreate(0x10n, undefined);

    expect(emitted).toEqual([]);
    expect(lost.map((loss) => [loss.kind, loss.hwnd])).toEqual([
      ["vanished-create", "0x10"],
      ["vanished-create", "0x10"],
    ]);
  });

  it("emits an owned SHOW as observed, once, and re-sights the hwnd after destroy", () => {
    const emitted: WindowInfo[] = [];
    const lost: RawWindowLoss[] = [];
    const tracker = new WindowsWindowTracker({
      emit: (seen) => emitted.push(seen),
      lost: (loss) => lost.push(loss),
    });
    const hiddenTab = info({
      hwnd: 0x20n,
      pid: 7,
      className: "PseudoConsoleWindow",
      ownerHwnd: "0x100",
      visible: false,
    });
    const shownTab = { ...hiddenTab, visible: true };

    tracker.onCreate(0x20n, hiddenTab);
    tracker.onShow(0x20n, shownTab);
    tracker.onShow(0x20n, shownTab);
    tracker.onDestroy(0x20n);
    tracker.onShow(0x20n, shownTab);

    expect(emitted.map((seen) => seen.hwndText)).toEqual(["0x20", "0x20"]);
    expect(lost).toEqual([]);
  });

  it("accounts a pending handle destroyed with no SHOW as never visible, not as a loss", () => {
    const emitted: WindowInfo[] = [];
    const lost: RawWindowLoss[] = [];
    const tracker = new WindowsWindowTracker({
      emit: (seen) => emitted.push(seen),
      lost: (loss) => lost.push(loss),
    });

    tracker.onCreate(
      0x30n,
      info({ hwnd: 0x30n, className: "ConsoleWindowClass", visible: false }),
    );
    tracker.resolvePending(() => undefined);
    tracker.onDestroy(0x30n);
    tracker.finish();

    expect(emitted).toEqual([]);
    expect(lost).toEqual([]);
  });

  it("records a pending handle that vanished without its DESTROY as unresolved at finish", () => {
    const lost: RawWindowLoss[] = [];
    const tracker = new WindowsWindowTracker({
      emit: () => {},
      lost: (loss) => lost.push(loss),
    });

    tracker.onCreate(
      0x40n,
      info({
        hwnd: 0x40n,
        pid: 42,
        className: "ConsoleWindowClass",
        visible: false,
      }),
    );
    tracker.resolvePending(() => undefined);
    tracker.finish();

    expect(lost).toEqual([
      expect.objectContaining({
        kind: "pending-disappeared",
        hwnd: "0x40",
        pid: 42,
        className: "ConsoleWindowClass",
      }),
    ]);
  });

  it("records a vanished SHOW with its pending evidence and does not double-count its DESTROY", () => {
    const emitted: WindowInfo[] = [];
    const lost: RawWindowLoss[] = [];
    const tracker = new WindowsWindowTracker({
      emit: (seen) => emitted.push(seen),
      lost: (loss) => lost.push(loss),
    });

    tracker.onCreate(
      0x50n,
      info({
        hwnd: 0x50n,
        pid: 7,
        className: "PseudoConsoleWindow",
        ownerHwnd: "0x100",
        visible: false,
      }),
    );
    tracker.onShow(0x50n, undefined);
    tracker.onDestroy(0x50n);
    tracker.finish();

    expect(emitted).toEqual([]);
    expect(lost).toEqual([
      expect.objectContaining({
        kind: "vanished-show",
        hwnd: "0x50",
        pid: 7,
        className: "PseudoConsoleWindow",
        ownerHwnd: "0x100",
      }),
    ]);
  });

  it("needs no loss for a SHOW whose window was already observed before it died", () => {
    const emitted: WindowInfo[] = [];
    const lost: RawWindowLoss[] = [];
    const tracker = new WindowsWindowTracker({
      emit: (seen) => emitted.push(seen),
      lost: (loss) => lost.push(loss),
    });

    tracker.onCreate(0x60n, info({ hwnd: 0x60n, className: "Notepad" }));
    tracker.onShow(0x60n, undefined);
    tracker.onDestroy(0x60n);

    expect(emitted.map((seen) => seen.hwndText)).toEqual(["0x60"]);
    expect(lost).toEqual([]);
  });

  it("resolves a pending console through the poll when it becomes visible", () => {
    const emitted: WindowInfo[] = [];
    const lost: RawWindowLoss[] = [];
    const tracker = new WindowsWindowTracker({
      emit: (seen) => emitted.push(seen),
      lost: (loss) => lost.push(loss),
    });
    const hidden = info({
      hwnd: 0x70n,
      pid: 9,
      className: "ConsoleWindowClass",
      visible: false,
    });

    tracker.onCreate(0x70n, hidden);
    tracker.resolvePending(() => ({ ...hidden, visible: true }));
    tracker.onDestroy(0x70n);
    tracker.finish();

    expect(emitted.map((seen) => seen.hwndText)).toEqual(["0x70"]);
    expect(lost).toEqual([]);
  });
});

const DEDICATED: DedicatedWindow = { hwnd: "0x100", pid: 900, windowId: "wo" };
const FAST = { controlWaitMs: 30, drainQuietMs: 5, drainTimeoutMs: 200 };
let clock = 1;

/** A minimal scripted source: controls emit unless scripted to lose their snapshot. */
class LossSource implements WindowObserverSource {
  startState: WindowSourceStart = {
    dedicated: DEDICATED,
    baseline: [],
    gaps: [],
  };
  consoleActions: ("emit" | "lose")[] = [];
  private listener: ((event: RawWindowEvent) => void) | undefined;
  private lossListener: ((loss: RawWindowLoss) => void) | undefined;
  private hwndSeq = 0x200;

  async start(
    onEvent: (event: RawWindowEvent) => void,
    onLoss: (loss: RawWindowLoss) => void,
  ): Promise<WindowSourceStart> {
    this.listener = onEvent;
    this.lossListener = onLoss;
    return this.startState;
  }

  private nextHwnd(): string {
    this.hwndSeq += 1;
    return `0x${this.hwndSeq.toString(16)}`;
  }

  async seedConsole(): Promise<SeededConsole> {
    const hwnd = this.nextHwnd();
    if ((this.consoleActions.shift() ?? "emit") === "lose") {
      this.lose({ kind: "vanished-create", hwnd, atMs: clock++ });
    } else {
      this.listener?.({
        hwnd,
        pid: 4_000,
        className: "PseudoConsoleWindow",
        title: "",
        visible: true,
        atMs: clock++,
      });
    }
    return { pid: 4_000, hwnd };
  }

  async seedTab(dedicated: DedicatedWindow): Promise<SeededTab> {
    const hwnd = this.nextHwnd();
    this.listener?.({
      hwnd,
      pid: 4_001,
      className: "PseudoConsoleWindow",
      title: "",
      ownerHwnd: dedicated.hwnd,
      visible: true,
      atMs: clock++,
    });
    return { hwnd, closed: true };
  }

  lose(loss: RawWindowLoss): void {
    this.lossListener?.(loss);
  }

  pump(): void {}
  errors(): string[] {
    return [];
  }
  async closeDedicated(): Promise<boolean> {
    return true;
  }
  async stop(): Promise<void> {}
}

describe("window observer loss accounting", () => {
  it("invalidates on an unresolved loss and never counts it as a sighting or control", async () => {
    const source = new LossSource();
    source.consoleActions = ["lose", "emit"];
    const observer = createWindowObserver(source, FAST);
    await observer.arm();
    await observer.runControlRound("before");
    observer.beginRun();
    source.lose({ kind: "vanished-create", hwnd: "0x70", atMs: clock++ });
    await observer.runControlRound("after");

    const report = await observer.finish(new Set());

    expect(report.controls.before.console).toBe(0);
    expect(report.controls.after).toEqual({ console: 1, tab: 1 });
    expect(report.sightings.some((sighting) => sighting.hwnd === "0x70")).toBe(
      false,
    );
    expect(report.lost).toEqual([
      expect.objectContaining({
        kind: "vanished-create",
        hwnd: "0x201",
        resolution: "unresolved",
      }),
      expect.objectContaining({
        kind: "vanished-create",
        hwnd: "0x70",
        phase: "run",
        resolution: "unresolved",
      }),
    ]);
    expect(report.gaps).toContainEqual({
      kind: "window-event-lost",
      detail: "vanished-create hwnd=0x70",
    });
    expect(report.valid).toBe(false);
  });

  it("evidences a baseline-pid loss as unrelated without invalidating", async () => {
    const source = new LossSource();
    source.startState = {
      dedicated: DEDICATED,
      baseline: [
        { hwnd: "0x50", pid: 5_000, className: "Notepad", visible: true },
      ],
      gaps: [],
    };
    const observer = createWindowObserver(source, FAST);
    await observer.arm();
    await observer.runControlRound("before");
    observer.beginRun();
    source.lose({
      kind: "pending-disappeared",
      hwnd: "0x80",
      pid: 5_000,
      className: "ConsoleWindowClass",
      atMs: clock++,
    });
    await observer.runControlRound("after");

    const report = await observer.finish(new Set());

    expect(report.lost).toEqual([
      expect.objectContaining({
        kind: "pending-disappeared",
        hwnd: "0x80",
        pid: 5_000,
        resolution: "unrelated",
      }),
    ]);
    expect(report.gaps).toEqual([]);
    expect(report.controls).toEqual({
      before: { console: 1, tab: 1 },
      after: { console: 1, tab: 1 },
    });
    expect(report.valid).toBe(true);
  });
});
