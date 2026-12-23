/**
 * One language server in the harness-agnostic artifact LSP config: what to
 * run, which files it owns and its settings. A harness adds its own discovery
 * fields when installing the config into a turn cwd.
 */
export interface ArtifactLspServer {
  /** Executable that starts the language server. */
  command: string;
  /** Arguments passed to the executable. */
  args: string[];
  /** File extensions the server handles, e.g. `.yaml`. */
  fileTypes: string[];
  /** Settings merged into the client's language-server configuration. */
  settings?: Record<string, unknown>;
}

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
