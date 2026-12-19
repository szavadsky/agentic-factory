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
  tmpDir?: string;
  bunPath?: string;
  scriptDir?: string;
}

/** A resolved, portable launch configuration for the YAML language server. */
export interface YamlLspLaunch {
  command: string;
  args: string[];
  env?: Record<string, string>;
}
