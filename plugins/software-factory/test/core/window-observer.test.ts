import { describe, expect, it } from "bun:test";
import { createWindowObserver } from "../../src/core/os/window-observer.js";
import type {
  DedicatedWindow,
  RawWindowEvent,
  RawWindowLoss,
  SeededConsole,
  SeededTab,
  WindowControlRef,
  WindowGap,
  WindowObserverSource,
  WindowSourceStart,
} from "../../src/core/os/window-observer-types.js";
import { createWindowsWindowObserverSource } from "../../src/core/os/windows-window-observer.js";

const DEDICATED: DedicatedWindow = {
  hwnd: "0x100",
  pid: 900,
  windowId: "wo-test",
};
const FAST = { controlWaitMs: 30, drainQuietMs: 5, drainTimeoutMs: 200 };

let clock = 1;
function raw(
  partial: Partial<RawWindowEvent> & { hwnd: string },
): RawWindowEvent {
  return {
    pid: undefined,
    className: "",
    title: "",
    visible: true,
    atMs: clock++,
    ...partial,
  };
}

type SeedAction = "emit" | "skip" | "throw";

/** A scripted source: tests push the exact events the native hook would emit. */
class FakeSource implements WindowObserverSource {
  readonly events: RawWindowEvent[] = [];
  startState: WindowSourceStart = {
    dedicated: DEDICATED,
    baseline: [],
    gaps: [],
  };
  consoleSeeds: SeedAction[] = [];
  tabSeeds: SeedAction[] = [];
  tabClosed = true;
  closeResult = true;
  captureErrors: string[] = [];
  startError?: Error;
  onClose?: () => void;
  onPump?: () => RawWindowEvent | undefined;
  closeCalls = 0;
  stopCalls = 0;
  private listener: ((event: RawWindowEvent) => void) | undefined;
  private hwndSeq = 0x200;
  private pidSeq = 4_000;

  async start(
    onEvent: (event: RawWindowEvent) => void,
    _onLoss: (loss: RawWindowLoss) => void,
  ): Promise<WindowSourceStart> {
    if (this.startError !== undefined) throw this.startError;
    this.listener = onEvent;
    return this.startState;
  }

  async seedConsole(mode: "show" | "hidden"): Promise<SeededConsole> {
    if (mode === "hidden")
      throw new Error("the observer never seeds a hidden console");
    const hwnd = this.nextHwnd();
    const seeded = { pid: this.pidSeq++, hwnd };
    const action = this.consoleSeeds.shift() ?? "emit";
    if (action === "throw") throw new Error("console seed failed");
    if (action === "emit") {
      this.emit(
        raw({ hwnd, pid: seeded.pid, className: "PseudoConsoleWindow" }),
      );
    }
    return seeded;
  }

  async seedTab(
    dedicated: DedicatedWindow,
    _title: string,
  ): Promise<SeededTab> {
    const action = this.tabSeeds.shift() ?? "emit";
    if (action === "throw") throw new Error("tab seed failed");
    if (action === "skip") return { closed: this.tabClosed };
    const hwnd = this.nextHwnd();
    this.emit(
      raw({
        hwnd,
        pid: this.pidSeq++,
        className: "PseudoConsoleWindow",
        ownerHwnd: dedicated.hwnd,
      }),
    );
    return { hwnd, closed: this.tabClosed };
  }

  emit(event: RawWindowEvent): void {
    this.events.push(event);
    this.listener?.(event);
  }

  pump(): void {
    const event = this.onPump?.();
    if (event !== undefined) this.emit(event);
  }

  errors(): string[] {
    return this.captureErrors;
  }

  async closeDedicated(): Promise<boolean> {
    this.closeCalls += 1;
    this.onClose?.();
    return this.closeResult;
  }

  async stop(): Promise<void> {
    this.stopCalls += 1;
  }

  private nextHwnd(): string {
    this.hwndSeq += 1;
    return `0x${this.hwndSeq.toString(16)}`;
  }
}

function controlRefs(
  sightings: readonly { control?: WindowControlRef }[],
): string[] {
  const refs: string[] = [];
  for (const sighting of sightings) {
    if (sighting.control !== undefined) {
      refs.push(`${sighting.control.round}:${sighting.control.kind}`);
    }
  }
  return refs;
}

describe("window observer", () => {
  it("registers both rounds of both controls separately and excludes them from the tally", async () => {
    const source = new FakeSource();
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
    source.emit(
      raw({ hwnd: "0x60", pid: 6_001, className: "Notepad", title: "tree" }),
    );
    source.emit(
      raw({
        hwnd: "0x50",
        pid: 5_000,
        className: "Notepad",
        title: "unrelated",
      }),
    );
    await observer.runControlRound("after");

    const report = await observer.finish(new Set([6_001]));

    expect(report.valid).toBe(true);
    expect(report.controls).toEqual({
      before: { console: 1, tab: 1 },
      after: { console: 1, tab: 1 },
    });
    expect(controlRefs(report.sightings)).toEqual([
      "before:console",
      "before:tab",
      "after:console",
      "after:tab",
    ]);
    expect(report.tree.map((sighting) => sighting.hwnd)).toEqual(["0x60"]);
    expect(report.unrelated.map((sighting) => sighting.hwnd)).toEqual(["0x50"]);
    expect(report.unknown).toEqual([]);
    expect(source.closeCalls).toBe(1);
    expect(source.stopCalls).toBe(1);
    await observer.dispose();
    expect(source.stopCalls).toBe(1);
  });

  it("separates unrelated activity from unknown ownership and invalidates the measurement", async () => {
    const source = new FakeSource();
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
    source.emit(raw({ hwnd: "0x60", pid: 6_001, className: "Notepad" }));
    source.emit(raw({ hwnd: "0x50", pid: 5_000, className: "Notepad" }));
    source.emit(raw({ hwnd: "0x70", pid: 7_000, className: "Notepad" }));
    source.emit(
      raw({
        hwnd: "0x72",
        className: "PseudoConsoleWindow",
        ownerHwnd: "0x999",
      }),
    );
    source.emit(
      raw({
        hwnd: "0x80",
        pid: 18_204,
        className: "CASCADIA_HOSTING_WINDOW_CLASS",
      }),
    );
    source.emit(
      raw({
        hwnd: "0x81",
        pid: 6_001,
        className: "PseudoConsoleWindow",
        ownerHwnd: "0x80",
      }),
    );
    source.emit(
      raw({
        hwnd: "0x73",
        pid: 9_999,
        className: "PseudoConsoleWindow",
        ownerHwnd: "0x50",
      }),
    );
    await observer.runControlRound("after");

    const report = await observer.finish(new Set([6_001]));

    expect(report.valid).toBe(false);
    expect(report.tree.map((sighting) => sighting.hwnd)).toEqual([
      "0x60",
      "0x80",
      "0x81",
    ]);
    expect(report.unrelated.map((sighting) => sighting.hwnd)).toEqual([
      "0x50",
      "0x73",
    ]);
    expect(report.unknown.map((sighting) => sighting.hwnd)).toEqual([
      "0x70",
      "0x72",
    ]);
    expect(report.gaps).toEqual([
      {
        kind: "unknown-ownership",
        detail: "2 sighting(s) with unresolved ownership",
      },
    ]);
  });

  it("invalidates the measurement when one round misses a control", async () => {
    const source = new FakeSource();
    source.consoleSeeds = ["skip", "emit"];
    source.tabSeeds = ["emit", "emit"];
    const observer = createWindowObserver(source, FAST);
    await observer.arm();
    await observer.runControlRound("before");
    observer.beginRun();
    await observer.runControlRound("after");

    const report = await observer.finish(new Set());

    expect(report.controls).toEqual({
      before: { console: 0, tab: 1 },
      after: { console: 1, tab: 1 },
    });
    expect(
      report.gaps.filter((gap) => gap.kind === "missed-console-control"),
    ).toEqual([
      {
        kind: "missed-console-control",
        detail: "before round registered no console control",
      },
    ]);
    expect(report.valid).toBe(false);
  });

  it("reports every capture failure as an invalidating gap", async () => {
    const source = new FakeSource();
    source.startState = {
      dedicated: DEDICATED,
      baseline: [],
      gaps: [{ kind: "wt-missing", detail: "no wt" }],
    };
    source.consoleSeeds = ["throw", "emit"];
    source.tabSeeds = ["emit", "emit"];
    source.tabClosed = false;
    source.captureErrors = ["pump blew up"];
    source.closeResult = false;
    const observer = createWindowObserver(source, FAST);
    await observer.arm();
    await observer.runControlRound("before");
    observer.beginRun();
    await observer.runControlRound("after");

    const report = await observer.finish(new Set());

    expect(new Set(report.gaps.map((gap) => gap.kind))).toEqual(
      new Set<WindowGap["kind"]>([
        "wt-missing",
        "control-seed-failed",
        "missed-console-control",
        "tab-not-closed",
        "pump-error",
        "dedicated-close-failed",
      ]),
    );
    expect(report.valid).toBe(false);
  });

  it("collects a capture error raised while closing the dedicated window", async () => {
    const source = new FakeSource();
    source.consoleSeeds = ["emit", "emit"];
    source.tabSeeds = ["emit", "emit"];
    source.onClose = () => {
      source.captureErrors.push("pump failed during close");
    };
    const observer = createWindowObserver(source, FAST);
    await observer.arm();
    await observer.runControlRound("before");
    observer.beginRun();
    await observer.runControlRound("after");

    const report = await observer.finish(new Set());

    expect(report.gaps).toEqual([
      { kind: "pump-error", detail: "pump failed during close" },
    ]);
    expect(report.valid).toBe(false);
  });

  it("reports a start rejection as a hook failure and seeds no controls", async () => {
    const source = new FakeSource();
    source.startError = new Error("SetWinEventHook returned NULL");
    const observer = createWindowObserver(source, FAST);

    const armed = await observer.arm();

    expect(armed.dedicated).toBeUndefined();
    await observer.runControlRound("before");
    const report = await observer.finish(new Set());
    expect(report.controls).toEqual({
      before: { console: 0, tab: 0 },
      after: { console: 0, tab: 0 },
    });
    expect(report.sightings).toEqual([]);
    expect(report.gaps).toContainEqual({
      kind: "hook-failed",
      detail: "SetWinEventHook returned NULL",
    });
    expect(report.valid).toBe(false);
    expect(source.stopCalls).toBe(1);
    expect(source.closeCalls).toBe(0);
  });

  it("times out a queue that keeps producing events instead of trusting its quiet", async () => {
    const source = new FakeSource();
    source.consoleSeeds = ["emit", "emit"];
    source.tabSeeds = ["emit", "emit"];
    let noise = 0x900;
    source.onPump = () =>
      raw({
        hwnd: `0x${(noise++).toString(16)}`,
        pid: 7_000,
        className: "Notepad",
      });
    const observer = createWindowObserver(source, {
      controlWaitMs: 30,
      drainQuietMs: 10,
      drainTimeoutMs: 40,
    });
    await observer.arm();
    await observer.runControlRound("before");
    observer.beginRun();
    await observer.runControlRound("after");

    const report = await observer.finish(new Set());

    expect(report.gaps.map((gap) => gap.kind)).toContain("drain-timeout");
    expect(report.gaps.map((gap) => gap.kind)).toContain("unknown-ownership");
    expect(report.valid).toBe(false);
  });

  it("does not seed controls when capture never armed", async () => {
    const source = new FakeSource();
    source.startState = {
      dedicated: undefined,
      baseline: [],
      gaps: [{ kind: "unsupported-platform", detail: "not Windows" }],
    };
    const observer = createWindowObserver(source, FAST);
    await observer.arm();
    await observer.runControlRound("before");

    const report = await observer.finish(new Set());

    expect(report.sightings).toEqual([]);
    expect(new Set(report.gaps.map((gap) => gap.kind))).toEqual(
      new Set([
        "unsupported-platform",
        "missed-console-control",
        "missed-tab-control",
      ]),
    );
    expect(report.valid).toBe(false);
  });
});

const CAPTURE_GAPS = new Set([
  "hook-failed",
  "wt-missing",
  "dedicated-window-missing",
  "dedicated-pane-missing",
  "dedicated-close-failed",
  "control-seed-failed",
  "missed-console-control",
  "missed-tab-control",
  "tab-not-closed",
  "drain-timeout",
  "pump-error",
  "window-event-lost",
]);

describe.skipIf(process.platform !== "win32")(
  "window observer (live Windows capture)",
  () => {
    it.skipIf(process.platform === "win32")(
      "registers both control rounds and never sights a hidden console",
      async () => {
        const source = createWindowsWindowObserverSource();
        const observer = createWindowObserver(source);
        try {
          const handle = await observer.arm();
          expect(handle.dedicated).toBeDefined();
          await observer.runControlRound("before");
          const hidden = await source.seedConsole("hidden");
          await Bun.sleep(150);
          source.pump();
          observer.beginRun();
          await observer.runControlRound("after");

          const report = await observer.finish(new Set([process.pid]));

          expect(report.controls).toEqual({
            before: { console: 1, tab: 1 },
            after: { console: 1, tab: 1 },
          });
          expect(controlRefs(report.sightings).sort()).toEqual([
            "after:console",
            "after:tab",
            "before:console",
            "before:tab",
          ]);
          expect(
            report.sightings.some((sighting) => sighting.hwnd === hidden.hwnd),
          ).toBe(false);
          expect(
            report.gaps.filter((gap) => CAPTURE_GAPS.has(gap.kind)),
          ).toEqual([]);
        } finally {
          await observer.dispose();
        }
      },
      120_000,
    );
  },
);
