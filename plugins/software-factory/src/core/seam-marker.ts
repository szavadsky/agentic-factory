/**
 * Seam identity carried in the environment. Every seam child (gate, harness
 * turn) starts with `FACTORY_SEAM=<launchId>:<seamId>`, which its descendants
 * inherit wherever they `cd` or `setsid` to, so membership follows who started
 * a process, never where it sits. Helpers the factory runs for itself carry no
 * marker.
 *
 * A seam nested inside another appends its own id to the parent's id
 * (`<parent>/<child>`), so the enclosing seam keeps ownership of the whole
 * subtree while the launch marker still names the outer launch for takeover.
 */

import { randomUUID } from "node:crypto";

/** The environment name that carries the marker. */
export const SEAM_ENV = "FACTORY_SEAM";

/** Separator between a seam id and a nested seam beneath it. */
const SEAM_SEPARATOR = "/";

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

/** A fresh seam id nested inside `parent`, or top-level when absent. */
export function nestedSeamId(parent: string | undefined): string {
  const id = newSeamId();
  return parent === undefined ? id : `${parent}${SEAM_SEPARATOR}${id}`;
}

/** The parent seam id of a nested seam id, or undefined at top level. */
export function seamParent(seamId: string): string | undefined {
  const at = seamId.lastIndexOf(SEAM_SEPARATOR);
  return at > 0 && at < seamId.length - 1 ? seamId.slice(0, at) : undefined;
}

/** Whether `seamId` is `scope` itself or nested beneath it. */
export function seamInScope(seamId: string, scope: string): boolean {
  return seamId === scope || seamId.startsWith(`${scope}${SEAM_SEPARATOR}`);
}

/** Whether `seamId` or one of its enclosing seams is in `live`. */
export function seamIsLive(seamId: string, live: ReadonlySet<string>): boolean {
  let current: string | undefined = seamId;
  while (current !== undefined) {
    if (live.has(current)) return true;
    current = seamParent(current);
  }
  return false;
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
