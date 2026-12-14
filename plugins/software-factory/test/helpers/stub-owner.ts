/** The ownership proof a stub records about itself, read by the same host seam cleanup compares against. */

import fs from "node:fs";
import { hostOs } from "../../src/core/os/index.js";

/** The file a stub appends its ownership records to, beside its `ready` marker. */
export const STUB_OWNERS = "ready.owners";

/**
 * One stub invocation's ownership proof: its pid and the opaque start token
 * the host reported while that process was live. Cleanup signals the pid only
 * while the host still reports the same token, so a pid reuser is spared and
 * a missing token is surfaced rather than guessed at (design item 27).
 */
export interface StubOwner {
  pid: number;
  /** The host start token; absent when the stub could not read its own. */
  start?: string;
}

/** Appends this process's pid and host start token to `file`. */
export function recordStubOwner(file: string): void {
  const start = hostOs().processStartTime(process.pid);
  const record: StubOwner =
    start === undefined ? { pid: process.pid } : { pid: process.pid, start };
  fs.appendFileSync(file, `${JSON.stringify(record)}\n`);
}
