/** The process default the prompt readers load instead of the shipped one. */

import path from "node:path";

export const FIXTURE_PROCESS_DEFAULT = path.join(
  import.meta.dir,
  "..",
  "fixtures",
  "process",
  "process.yaml",
);
