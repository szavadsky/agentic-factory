/**
 * What one preparer turn delivered, or why the boundary must render whole.
 * The infra variant propagates, never a fallback render.
 */

import type { PackSection } from "./context-pack/types.js";
import type { OutageStop } from "./outage-retry.js";

export type PackPreparerReport =
  | { fullSections: PackSection[] }
  | { failure: string }
  | { infra: OutageStop };
