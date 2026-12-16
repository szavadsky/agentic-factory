/**
 * Shapes of `config/test-quarantine.json`: whole test files quarantined
 * per platform, each entry naming why and who owns re-enabling it.
 */
import type { HostPlatform } from "../src/core/os/types.js";

/** One quarantined test file: why it is out, and the task that owns it. */
export interface QuarantineEntry {
  /** Package-relative test file path, forward slashes. */
  file: string;
  /** Why the file is quarantined on this platform. */
  reason: string;
  /** Task slug that owns re-enabling the file. */
  owner: string;
}

/** Quarantined files by host platform. */
export type TestQuarantine = Record<HostPlatform, QuarantineEntry[]>;
