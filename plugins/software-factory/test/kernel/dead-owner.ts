import os from "node:os";
import type { RecordOwner } from "../../src/kernel/types.js";

/** Already-dead owner for simulating crashed records in-process. */
export function deadOwner(patch: Partial<RecordOwner> = {}): RecordOwner {
  return {
    launchId: "dead-launch",
    pid: 999_999_999,
    host: os.hostname(),
    ...patch,
  };
}
