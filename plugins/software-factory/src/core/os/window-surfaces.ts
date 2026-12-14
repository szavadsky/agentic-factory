/**
 * Window classes the observer distinguishes, in one place: the native hook
 * filters on them and the observer classifies by them, so a class string
 * drifting in one file would silently disable the other's half.
 */

import type { WindowSightingKind } from "./window-observer-types.js";

/** `CASCADIA_HOSTING_WINDOW_CLASS`: the Windows Terminal window class. */
export const TERMINAL_WINDOW_CLASS = "CASCADIA_HOSTING_WINDOW_CLASS";
/** A real console window; its owner is conhost, not the console's client. */
export const CONSOLE_WINDOW_CLASS = "ConsoleWindowClass";
/** The pseudoconsole surface a delegated or tab console shows through. */
export const PSEUDO_CONSOLE_WINDOW_CLASS = "PseudoConsoleWindow";

/** A console surface: a real console or a pseudoconsole. */
export function isConsoleSurface(className: string): boolean {
  return (
    className === CONSOLE_WINDOW_CLASS ||
    className === PSEUDO_CONSOLE_WINDOW_CLASS
  );
}

/** The sighting kind a live window proves, or undefined for any other top-level window. */
export function surfaceKind(
  className: string,
  ownerHwnd: string | undefined,
): WindowSightingKind | undefined {
  if (className === TERMINAL_WINDOW_CLASS) return "terminal-window";
  if (!isConsoleSurface(className)) return undefined;
  return ownerHwnd === undefined ? "console" : "tab";
}
