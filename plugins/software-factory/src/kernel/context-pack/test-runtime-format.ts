/** Formatters for the test-runtimes summary line. */

import { formatHostSlowdown } from "../gate-timing.js";
import type { SuiteWall } from "../test-runtimes-types.js";

export function formatDurationMs(ms: number): string {
  return ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(2)}s`;
}

export function formatDeltaMs(deltaMs: number): string {
  if (deltaMs > 0) return `+${formatDurationMs(deltaMs)}`;
  if (deltaMs < 0) return `-${formatDurationMs(-deltaMs)}`;
  return "0ms";
}

export function pluralTests(count: number): string {
  return `${count} ${count === 1 ? "test" : "tests"}`;
}

export function pluralSharedTests(count: number): string {
  return `${count} ${count === 1 ? "shared test" : "shared tests"}`;
}

export function suiteWallTimingText(wall: SuiteWall): string {
  return `${formatDurationMs(wall.wallMs)} run, ${formatDurationMs(wall.waitMs)} wait, host ${formatHostSlowdown(wall.hostSlowdown)}`;
}
