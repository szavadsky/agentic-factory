/**
 * The user32 surface the window observer drives: the create/show hook's
 * symbols, the live-window snapshot, and top-level enumeration. Kept apart
 * from the observation logic so the FFI declarations stay typed in one
 * place and the source module stays about behavior.
 */

import { dlopen, FFIType, JSCallback } from "bun:ffi";
import type { User32Symbols, WindowInfo } from "./windows-window-types.js";

/** `EVENT_OBJECT_CREATE` through `EVENT_OBJECT_VALUECHANGE` bracket the events read here. */
export const EVENT_OBJECT_CREATE = 0x8000;
export const EVENT_OBJECT_DESTROY = 0x8001;
export const EVENT_OBJECT_SHOW = 0x8002;
export const EVENT_OBJECT_VALUECHANGE = 0x800f;
/** `WINEVENT_OUTCONTEXT`: events arrive through this thread's message queue. */
export const WINEVENT_OUTCONTEXT = 0;
/** `WINEVENT_SKIPOWNPROCESS`: this process shows no windows of its own. */
export const WINEVENT_SKIPOWNPROCESS = 0x0002;
export const PM_REMOVE = 0x0001;
export const PM_NOYIELD = 0x0002;
export const WM_CLOSE = 0x0010;
export const WM_QUIT = 0x0012;
const GW_OWNER = 4;
/** `SMTO_ABORTIFHUNG`: a hung Terminal must not stall the close. */
export const SMTO_ABORTIFHUNG = 0x0002;
const TEXT_BUFFER_CHARS = 1024;

/** The user32 surface, typed locally; callbacks pass through JSCallback. */
let user32Cache: User32Symbols | undefined;

/** user32, opened on first use so importing this module is safe off win32. */
export function user32(): User32Symbols {
  user32Cache ??= dlopen("user32.dll", {
    SetWinEventHook: {
      args: [
        FFIType.u32,
        FFIType.u32,
        FFIType.ptr,
        FFIType.function,
        FFIType.u32,
        FFIType.u32,
        FFIType.u32,
      ],
      returns: FFIType.ptr,
    },
    UnhookWinEvent: { args: [FFIType.ptr], returns: FFIType.i32 },
    PeekMessageW: {
      args: [FFIType.ptr, FFIType.ptr, FFIType.u32, FFIType.u32, FFIType.u32],
      returns: FFIType.i32,
    },
    DispatchMessageW: { args: [FFIType.ptr], returns: FFIType.ptr },
    GetWindowThreadProcessId: {
      args: [FFIType.ptr, FFIType.ptr],
      returns: FFIType.u32,
    },
    GetClassNameW: {
      args: [FFIType.ptr, FFIType.ptr, FFIType.i32],
      returns: FFIType.i32,
    },
    GetWindowTextW: {
      args: [FFIType.ptr, FFIType.ptr, FFIType.i32],
      returns: FFIType.i32,
    },
    IsWindowVisible: { args: [FFIType.ptr], returns: FFIType.i32 },
    IsWindow: { args: [FFIType.ptr], returns: FFIType.i32 },
    GetWindow: { args: [FFIType.ptr, FFIType.u32], returns: FFIType.ptr },
    EnumWindows: {
      args: [FFIType.function, FFIType.ptr],
      returns: FFIType.i32,
    },
    SendMessageTimeoutW: {
      args: [
        FFIType.ptr,
        FFIType.u32,
        FFIType.ptr,
        FFIType.ptr,
        FFIType.u32,
        FFIType.u32,
        FFIType.ptr,
      ],
      returns: FFIType.ptr,
    },
  }).symbols as unknown as User32Symbols;
  return user32Cache;
}

export function hwndText(hwnd: bigint): string {
  return `0x${hwnd.toString(16)}`;
}

export function pointerValue(value: bigint | null): bigint | undefined {
  return value === null || value === 0n ? undefined : value;
}

/** A window's text; a window dying mid-read reports nothing. */
function readWindowText(
  hwnd: bigint,
  read: (hwnd: bigint, buf: Uint16Array, len: number) => number,
): string {
  const buf = new Uint16Array(TEXT_BUFFER_CHARS);
  const len = read(hwnd, buf, TEXT_BUFFER_CHARS);
  if (len <= 0) return "";
  let text = "";
  for (let i = 0; i < Math.min(len, buf.length); i++) {
    text += String.fromCharCode(buf[i] ?? 0);
  }
  return text;
}

/**
 * One callback-time snapshot; a dead window snapshots as undefined.
 * A window that dies mid-read also snapshots as undefined, so a partial
 * snapshot (empty class, not visible) is a lost snapshot, never false
 * evidence of a hidden window.
 */
export function snapshot(
  u: User32Symbols,
  pidBuffer: Uint32Array,
  hwnd: bigint,
): WindowInfo | undefined {
  if (u.IsWindow(hwnd) === 0) return undefined;
  pidBuffer[0] = 0;
  u.GetWindowThreadProcessId(hwnd, pidBuffer);
  const owner = pointerValue(u.GetWindow(hwnd, GW_OWNER));
  const info: WindowInfo = {
    hwnd,
    hwndText: hwndText(hwnd),
    pid: pidBuffer[0] === 0 ? undefined : pidBuffer[0],
    className: readWindowText(hwnd, u.GetClassNameW),
    title: readWindowText(hwnd, u.GetWindowTextW),
    ownerHwnd: owner === undefined ? undefined : hwndText(owner),
    visible: u.IsWindowVisible(hwnd) !== 0,
  };
  if (u.IsWindow(hwnd) === 0) return undefined;
  return info;
}

/** Every top-level window, in enumeration order. */
export function enumWindows(
  u: User32Symbols,
  pidBuffer: Uint32Array,
): WindowInfo[] {
  const found: WindowInfo[] = [];
  const callback = new JSCallback(
    (hwnd: bigint) => {
      const info = snapshot(u, pidBuffer, hwnd);
      if (info !== undefined) found.push(info);
      return 1;
    },
    { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
  );
  try {
    u.EnumWindows(callback, 0n);
  } finally {
    callback.close();
  }
  return found;
}
