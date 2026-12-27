/** One harness entry of the run config, as the kernel and the adapters read it. */

import type { CompactionVerdictPatterns } from "../../harness/acpx/compaction-types.js";
import type { AcpxConfig } from "../../harness/acpx/config.js";
import type { HarnessConfigFile } from "../../harness/local-config-types.js";

/** One harness entry's compaction policy; disabling it records why. */
interface HarnessCompactionConfig {
  enabled: boolean;
  /** Why this harness does not compact; present when `enabled` is false. */
  reason?: string;
  /**
   * Review rounds whose ended session is compacted. Absent compacts every
   * review round; non-review steps ignore the rule. Round numbers are 1-based.
   */
  reviewIterations?: number[];
  /** Slash command replacing `/compact` for an acpx harness. */
  command?: string;
  /** How a harness without the ACP compaction event reports the result. */
  verdict?: CompactionVerdictPatterns;
}

/** One run-config harness entry with its profile merged in. */
export interface HarnessConfig {
  /** Adapter binding; absent only for a harness the caller injects. */
  acpx?: AcpxConfig;
  /** Executable override; absent resolves through PATH. */
  binary?: string;
  /** Semaphore this harness's live sessions hold; absent means no harness limit. */
  semaphore?: string;
  /** Compaction policy; the schema defaults an absent acpx policy from `acpx.compact`. */
  compaction: HarnessCompactionConfig;
  /** acpx process options: `args`, `env` and `envAppend`. */
  options?: Record<string, unknown>;
  /** The harness's own config files, by name. */
  config?: Record<string, HarnessConfigFile>;
}
