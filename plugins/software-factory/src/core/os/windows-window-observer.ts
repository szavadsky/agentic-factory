/**
 * The native window-observer source: a `SetWinEventHook` create/show hook
 * on user32 pumped by a short timer, the dedicated Windows Terminal window
 * the tab controls live in, and the seed spawns that show real consoles
 * and tabs (`window-seeds.ts`). Windows Terminal delegation creates a
 * console surface hidden and flips it visible a few hundred ms later
 * without a show event, so the hook records every creation and resolves
 * visibility from the pump; a hidden conhost therefore never becomes a
 * sighting, and no window is sampled into existence between polls.
 */

import { FFIType, JSCallback } from "bun:ffi";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  DedicatedWindow,
  RawWindowEvent,
  SeededConsole,
  SeededTab,
  WindowGap,
  WindowObserverSource,
  WindowSourceStart,
} from "./window-observer-types.js";
import {
  runSeedChild,
  runWtCommand,
  SHOW_HOLD_MS,
  writeSeedScript,
} from "./window-seeds.js";
import {
  isConsoleSurface,
  PSEUDO_CONSOLE_WINDOW_CLASS,
  TERMINAL_WINDOW_CLASS,
} from "./window-surfaces.js";
import {
  EVENT_OBJECT_CREATE,
  EVENT_OBJECT_DESTROY,
  EVENT_OBJECT_SHOW,
  EVENT_OBJECT_VALUECHANGE,
  enumWindows,
  hwndText,
  PM_NOYIELD,
  PM_REMOVE,
  pointerValue,
  SMTO_ABORTIFHUNG,
  snapshot,
  user32,
  WINEVENT_OUTCONTEXT,
  WINEVENT_SKIPOWNPROCESS,
  WM_CLOSE,
  WM_QUIT,
} from "./windows-window-api.js";
import type { WindowInfo } from "./windows-window-types.js";

/** Message-pump period while armed; a created surface is resolved within it. */
const PUMP_INTERVAL_MS = 2;
/** Dedicated-window creation waits out a cold Terminal start. */
const DEDICATED_TIMEOUT_MS = 20_000;
/** The dedicated window's first pane needs its shell to start. */
const PANE_TIMEOUT_MS = 10_000;
/** A seeded tab's shell may take seconds to start, become visible and exit. */
const TAB_TIMEOUT_MS = 20_000;
/** The seeded tab's shell stays up long enough for the hook to resolve visibility. */
const TAB_HOLD_MS = 1_500;
const CLOSE_TIMEOUT_MS = 5_000;

/** The native source over one hook, one pump timer and one dedicated window. */
class WindowsWindowSource implements WindowObserverSource {
  private readonly u = user32();
  private readonly pidBuffer = new Uint32Array(1);
  private readonly message = new Uint8Array(64);
  private readonly captureErrors: string[] = [];
  private readonly emitted = new Set<string>();
  private readonly pending = new Set<bigint>();
  private hook: bigint | undefined;
  private hookCallback: JSCallback | undefined;
  private timer: ReturnType<typeof setInterval> | undefined;
  private listener: ((event: RawWindowEvent) => void) | undefined;
  private seedDir: string | undefined;
  private seedScript: string | undefined;

  async start(
    onEvent: (event: RawWindowEvent) => void,
  ): Promise<WindowSourceStart> {
    this.listener = onEvent;
    if (process.platform !== "win32") {
      return {
        baseline: [],
        gaps: [
          {
            kind: "unsupported-platform",
            detail: `window observation is Windows-only (host platform ${process.platform})`,
          },
        ],
      };
    }
    this.hookCallback = new JSCallback(
      (_hook: bigint, event: number, hwnd: bigint, idObject: number) =>
        this.onWinEvent(event, hwnd, idObject),
      {
        args: [
          FFIType.ptr,
          FFIType.u32,
          FFIType.ptr,
          FFIType.i32,
          FFIType.i32,
          FFIType.u32,
          FFIType.u32,
        ],
        returns: FFIType.void,
      },
    );
    const hook = pointerValue(
      this.u.SetWinEventHook(
        EVENT_OBJECT_CREATE,
        EVENT_OBJECT_VALUECHANGE,
        0n,
        this.hookCallback,
        0,
        0,
        WINEVENT_OUTCONTEXT | WINEVENT_SKIPOWNPROCESS,
      ),
    );
    if (hook === undefined) {
      this.hookCallback.close();
      this.hookCallback = undefined;
      throw new Error("SetWinEventHook returned NULL");
    }
    this.hook = hook;
    this.timer = setInterval(() => this.pump(), PUMP_INTERVAL_MS);
    const baseline = this.enumWindows().map((window) => ({
      hwnd: window.hwndText,
      pid: window.pid,
      className: window.className,
      visible: window.visible,
    }));
    const gaps: WindowGap[] = [];
    const dedicated = await this.createDedicated(gaps);
    return { dedicated, baseline, gaps };
  }

  private enumWindows(): WindowInfo[] {
    return enumWindows(this.u, this.pidBuffer);
  }

  private onWinEvent(event: number, hwnd: bigint, idObject: number): void {
    if (idObject !== 0 || hwnd === 0n) return;
    if (event === EVENT_OBJECT_DESTROY) {
      // Handles are reused; a new window under this hwnd must be sighted again.
      this.emitted.delete(hwndText(hwnd));
      this.pending.delete(hwnd);
      return;
    }
    try {
      const info = snapshot(this.u, this.pidBuffer, hwnd);
      if (info === undefined) return; // a window gone before its snapshot was taken
      if (event === EVENT_OBJECT_CREATE) {
        if (info.visible) this.emit(info);
        else if (
          isConsoleSurface(info.className) ||
          info.className === TERMINAL_WINDOW_CLASS
        ) {
          this.pending.add(hwnd);
        }
        return;
      }
      if (event === EVENT_OBJECT_SHOW && info.ownerHwnd === undefined) {
        this.emit(info);
      }
    } catch (err) {
      this.captureErrors.push(err instanceof Error ? err.message : String(err));
    }
  }

  private emit(info: WindowInfo): void {
    if (this.emitted.has(info.hwndText)) return;
    this.emitted.add(info.hwndText);
    this.listener?.({
      hwnd: info.hwndText,
      pid: info.pid,
      className: info.className,
      title: info.title,
      ownerHwnd: info.ownerHwnd,
      visible: info.visible,
      atMs: Date.now(),
    });
  }

  /** A created surface that became visible since the last pump is a sighting now. */
  private resolvePending(): void {
    for (const hwnd of this.pending) {
      const info = snapshot(this.u, this.pidBuffer, hwnd);
      if (info === undefined) {
        this.pending.delete(hwnd);
      } else if (info.visible) {
        this.pending.delete(hwnd);
        this.emit(info);
      }
    }
  }

  pump(): void {
    if (this.hook === undefined) return;
    try {
      while (
        this.u.PeekMessageW(this.message, 0n, 0, 0, PM_REMOVE | PM_NOYIELD) !==
        0
      ) {
        const view = new DataView(
          this.message.buffer,
          this.message.byteOffset,
          this.message.byteLength,
        );
        if (view.getUint32(8, true) === WM_QUIT) break;
        this.u.DispatchMessageW(this.message);
      }
    } catch (err) {
      this.captureErrors.push(err instanceof Error ? err.message : String(err));
    }
    try {
      this.resolvePending();
    } catch (err) {
      this.captureErrors.push(err instanceof Error ? err.message : String(err));
    }
  }

  private async createDedicated(
    gaps: WindowGap[],
  ): Promise<DedicatedWindow | undefined> {
    const baseline = new Set(
      this.enumWindows()
        .filter((window) => window.className === TERMINAL_WINDOW_CLASS)
        .map((window) => window.hwndText),
    );
    const windowId = `wo-window-observer-${process.pid}-${Date.now().toString(36)}`;
    try {
      await runWtCommand([
        "-w",
        windowId,
        "new-tab",
        "--title",
        "WO Window Observer",
      ]);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      gaps.push(
        code === "ENOENT"
          ? {
              kind: "wt-missing",
              detail: `Windows Terminal (wt.exe) is not installed or not on PATH: ${err instanceof Error ? err.message : String(err)}`,
            }
          : {
              kind: "dedicated-window-missing",
              detail: `creating the dedicated Terminal window failed: ${err instanceof Error ? err.message : String(err)}`,
            },
      );
      return undefined;
    }
    const found = await this.waitForTerminal(baseline);
    if (found === undefined) {
      gaps.push({
        kind: "dedicated-window-missing",
        detail: `no new Terminal window appeared within ${DEDICATED_TIMEOUT_MS}ms`,
      });
      return undefined;
    }
    const dedicated: DedicatedWindow = {
      hwnd: found.hwndText,
      pid: found.pid ?? 0,
      windowId,
    };
    const pane = await this.waitForPane(
      dedicated.hwnd,
      new Set(),
      PANE_TIMEOUT_MS,
    );
    if (pane === undefined) {
      gaps.push({
        kind: "dedicated-pane-missing",
        detail: `the dedicated Terminal window ${dedicated.hwnd} opened no shell surface within ${PANE_TIMEOUT_MS}ms`,
      });
    }
    return dedicated;
  }

  private async waitForTerminal(
    baseline: ReadonlySet<string>,
  ): Promise<WindowInfo | undefined> {
    const deadline = Date.now() + DEDICATED_TIMEOUT_MS;
    for (;;) {
      const found = this.enumWindows().find(
        (window) =>
          window.className === TERMINAL_WINDOW_CLASS &&
          !baseline.has(window.hwndText),
      );
      if (found !== undefined) return found;
      if (Date.now() >= deadline) return undefined;
      await Bun.sleep(100);
    }
  }

  /** The first visible console surface owned by `ownerHwnd` and not in `baseline`. */
  private async waitForPane(
    ownerHwnd: string,
    baseline: ReadonlySet<string>,
    timeoutMs: number,
  ): Promise<WindowInfo | undefined> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const found = this.enumWindows().find(
        (window) =>
          window.className === PSEUDO_CONSOLE_WINDOW_CLASS &&
          window.ownerHwnd === ownerHwnd &&
          window.visible &&
          !baseline.has(window.hwndText),
      );
      if (found !== undefined) return found;
      if (Date.now() >= deadline) return undefined;
      await Bun.sleep(50);
    }
  }

  async seedConsole(mode: "show" | "hidden"): Promise<SeededConsole> {
    const scriptMode = mode === "show" ? "console" : "hidden";
    const hold = mode === "show" ? String(SHOW_HOLD_MS) : "0";
    return runSeedChild(
      process.execPath,
      this.ensureSeedScript(),
      [scriptMode, hold],
      false,
    );
  }

  async seedTab(dedicated: DedicatedWindow, title: string): Promise<SeededTab> {
    const baseline = new Set(
      this.enumWindows()
        .filter(
          (window) =>
            window.className === PSEUDO_CONSOLE_WINDOW_CLASS &&
            window.ownerHwnd === dedicated.hwnd &&
            window.visible,
        )
        .map((window) => window.hwndText),
    );
    try {
      await runWtCommand([
        "-w",
        dedicated.windowId,
        "new-tab",
        "--title",
        title,
        "--",
        "powershell.exe",
        "-NoProfile",
        "-Command",
        `Start-Sleep -Milliseconds ${TAB_HOLD_MS}`,
      ]);
    } catch (err) {
      throw new Error(
        `opening a tab in the dedicated Terminal window failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    const pane = await this.waitForPane(
      dedicated.hwnd,
      baseline,
      TAB_TIMEOUT_MS,
    );
    if (pane === undefined) return { closed: false };
    const closed = await this.waitForClose(pane.hwnd);
    return { hwnd: pane.hwndText, closed };
  }

  private async waitForClose(hwnd: bigint): Promise<boolean> {
    const deadline = Date.now() + TAB_TIMEOUT_MS;
    for (;;) {
      this.pump();
      if (this.u.IsWindow(hwnd) === 0) return true;
      if (Date.now() >= deadline) return false;
      await Bun.sleep(25);
    }
  }

  errors(): string[] {
    return [...this.captureErrors];
  }

  async closeDedicated(dedicated: DedicatedWindow): Promise<boolean> {
    const hwnd = BigInt(dedicated.hwnd);
    try {
      this.u.SendMessageTimeoutW(
        hwnd,
        WM_CLOSE,
        0n,
        0n,
        SMTO_ABORTIFHUNG,
        2_000,
        new Uint8Array(16),
      );
    } catch {
      // A throwing close on an already-dead window is the same outcome
      // as a refused one; the liveness poll below decides.
    }
    const deadline = Date.now() + CLOSE_TIMEOUT_MS;
    for (;;) {
      this.pump();
      if (this.u.IsWindow(hwnd) === 0) return true;
      if (Date.now() >= deadline) return false;
      await Bun.sleep(100);
    }
  }

  private ensureSeedScript(): string {
    if (this.seedScript !== undefined) return this.seedScript;
    this.seedDir = fs.mkdtempSync(path.join(os.tmpdir(), "wo-seed-"));
    this.seedScript = writeSeedScript(this.seedDir);
    return this.seedScript;
  }

  async stop(): Promise<void> {
    if (this.timer !== undefined) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    if (this.hook !== undefined) {
      try {
        this.u.UnhookWinEvent(this.hook);
      } catch {
        // Unhooking a dead hook is harmless; the process is stopping anyway.
      }
      this.hook = undefined;
    }
    this.hookCallback?.close();
    this.hookCallback = undefined;
    this.listener = undefined;
    if (this.seedDir !== undefined) {
      fs.rmSync(this.seedDir, { recursive: true, force: true });
      this.seedDir = undefined;
      this.seedScript = undefined;
    }
  }
}

/** The native Windows window-observer source. */
export function createWindowsWindowObserverSource(): WindowObserverSource {
  return new WindowsWindowSource();
}
