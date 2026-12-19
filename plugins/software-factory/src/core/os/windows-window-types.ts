/**
 * The Win32 shapes the window observer's FFI layer carries: the user32
 * symbol surface and one live top-level window snapshot. Declarations only;
 * `windows-window-api.ts` binds them.
 */

import type { RawWindowLoss } from "./window-observer-types.js";

/** The user32 surface, typed locally; callbacks pass through JSCallback. */
export interface User32Symbols {
  SetWinEventHook: (
    min: number,
    max: number,
    mod: bigint,
    callback: unknown,
    pid: number,
    thread: number,
    flags: number,
  ) => bigint | null;
  UnhookWinEvent: (hook: bigint) => number;
  PeekMessageW: (
    msg: Uint8Array,
    hwnd: bigint,
    min: number,
    max: number,
    flags: number,
  ) => number;
  DispatchMessageW: (msg: Uint8Array) => bigint | null;
  GetWindowThreadProcessId: (hwnd: bigint, pid: Uint32Array) => number;
  GetClassNameW: (hwnd: bigint, buf: Uint16Array, len: number) => number;
  GetWindowTextW: (hwnd: bigint, buf: Uint16Array, len: number) => number;
  IsWindowVisible: (hwnd: bigint) => number;
  IsWindow: (hwnd: bigint) => number;
  GetWindow: (hwnd: bigint, cmd: number) => bigint | null;
  EnumWindows: (callback: unknown, param: bigint) => number;
  SendMessageTimeoutW: (
    hwnd: bigint,
    msg: number,
    w: bigint,
    l: bigint,
    flags: number,
    timeoutMs: number,
    result: Uint8Array,
  ) => bigint | null;
}

/** One live top-level window, snapshotted while it existed. */
export interface WindowInfo {
  hwnd: bigint;
  hwndText: string;
  pid?: number;
  className: string;
  title: string;
  ownerHwnd?: string;
  visible: boolean;
}

/** Where the tracker's decisions go: live windows are emitted, lost ones are reported. */
export interface WindowTrackerSink {
  emit(info: WindowInfo): void;
  lost(loss: RawWindowLoss): void;
}
