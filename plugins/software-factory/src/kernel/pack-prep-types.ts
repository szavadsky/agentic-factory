/** What one preparer turn delivered, or why the boundary must render whole. */

import type { PackSection } from "./context-pack/types.js";

export type PackPreparerReport =
  | { fullSections: PackSection[] }
  | { failure: string };
