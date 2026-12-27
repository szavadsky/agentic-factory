import type { CacheTtl } from "./types.js";

/** One config file a harness reads, declared as opaque data. */
export interface HarnessConfigFile {
  /**
   * Where the turn's cwd receives the file, relative to it and git-ignored.
   * Absent renders the file into the factory's state directory, where the
   * agent command, `args` or `env` name it as `{config.<name>}`.
   */
  path?: string;
  format: "yaml" | "json";
  /** Written as is, except `{retention}`: the run's `sessions.retention`. */
  content?: Record<string, unknown>;
  /**
   * Adds the artifact language servers while the run enables `lsp`; a file
   * with a `path` is not installed otherwise.
   */
  lsp?: {
    /** Dotted content key holding the server map. */
    at: string;
    /** One server entry; `{command}`, `{args}`, `{fileTypes}` and `{settings}` are filled in. */
    server: Record<string, unknown>;
  };
}

export interface LocalConfigOptions {
  files: Readonly<Record<string, HarnessConfigFile>> | undefined;
  /** The run's cache TTL, for the `{retention}` placeholder. */
  retention: CacheTtl;
  /** Factory state directory the rendered files live under. */
  stateRoot: string;
  /** The harness-agnostic artifact LSP config; absent while the run has LSP off. */
  lspConfig?: string;
}
