/**
 * Node/Bun `child_process` options for spawns that must stay headless on
 * Windows.
 *
 * `windowsHide: true` gives a console child its own hidden console, which
 * every descendant it spawns normally inherits. `detached: true` on Windows
 * maps to `DETACHED_PROCESS`, which strips that console: a descendant a
 * third-party wrapper later spawns without its own hide flag (node launcher,
 * turbo task, `.bin` shim) then allocates a fresh console, a visible Windows
 * Terminal window. Windows cleanup uses the native ppid-tree kill rather than
 * a detached process group, so detached is kept only on POSIX, where it
 * creates the process group `kill(-pgid)` reaps.
 */

import { hostOs } from "./index.js";
import type { HostPlatform } from "./types.js";

/** Node/Bun spawn options keeping a child headless on every host. */
export function headlessSpawnOptions(
  detached = false,
  platform: HostPlatform = hostOs().platform,
): { detached: boolean; windowsHide: true } {
  return {
    detached: platform === "windows" ? false : detached,
    windowsHide: true,
  };
}
