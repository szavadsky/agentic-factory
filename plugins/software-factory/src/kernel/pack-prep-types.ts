/** What one preparer turn delivered, or why the boundary must collapse every section. */

import type { PackSection } from "./context-pack/types.js";

export type PackPreparerReport =
  { sections: PackSection[] | undefined } | { failure: string };
