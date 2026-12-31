import type { ArtifactLspServer } from "../harness/lsp/types.js";

/** The harness-agnostic LSP config generated into the goal artifact folder. */
export interface ArtifactLspConfigFile {
  /** Language servers by id, with no harness-specific fields. */
  servers: Record<string, ArtifactLspServer>;
}

/** The artifact LSP files written into the goal folder. */
export interface ArtifactLspFiles {
  /** The harness-agnostic config written into the artifact folder. */
  config: string;
  /** Every kernel schema written beside it. */
  schemas: string[];
}
