/**
 * Seam identity carried in the environment. Every seam child (gate, harness
 * turn) starts with `FACTORY_SEAM=<launchId>:<seamId>`, which its descendants
 * inherit wherever they `cd` or `setsid` to, so membership follows who started
 * a process, never where it sits. Helpers the factory runs for itself carry no
 * marker.
 */

import { randomUUID } from "node:crypto";

/** The environment name that carries the marker. */
export const SEAM_ENV = "FACTORY_SEAM";

let launchId: string = randomUUID();

/** This process's launch id; a launch lock replaces the random default. */
export function currentLaunchId(): string {
  return launchId;
}

/** Makes `id` this process's launch id, written into the launch lock. */
export function setLaunchId(id: string): void {
  launchId = id;
}

/** A fresh launch id. */
export function generateLaunchId(): string {
  return randomUUID();
}

/** A fresh seam id, unique within and across launches. */
export function newSeamId(): string {
  return randomUUID();
}

/** The marker value for one seam of this launch. */
export function seamMarker(seamId: string): string {
  return `${launchId}:${seamId}`;
}

/** The launch and seam ids in a marker value; undefined when malformed. */
export function parseSeamMarker(
  marker: string,
): { launchId: string; seamId: string } | undefined {
  const split = marker.indexOf(":");
  if (split <= 0 || split === marker.length - 1) return undefined;
  return { launchId: marker.slice(0, split), seamId: marker.slice(split + 1) };
}
