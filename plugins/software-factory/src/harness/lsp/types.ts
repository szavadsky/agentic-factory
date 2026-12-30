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

/** The LSP protocol shapes the task-file frontmatter server speaks. */

interface LspPosition {
  line: number;
  character: number;
}

export interface LspDiagnostic {
  range: { start: LspPosition; end: LspPosition };
  severity: 1;
  source: string;
  message: string;
}

/** Options for resolving how to launch the YAML language server. */
export interface YamlLspLaunchOptions {
  spec: string;
  packageArgs: string[];
  cwd: string;
  pathEnv?: string;
  bunPath?: string;
  scriptDir?: string;
}

/** A resolved, portable launch configuration for the YAML language server. */
export interface YamlLspLaunch {
  command: string;
  args: string[];
}
