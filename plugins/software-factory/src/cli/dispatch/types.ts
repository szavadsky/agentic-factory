/** The CLI's public argument and dependency shapes. */

import type { LogLevel } from "../../core/logger-types.js";
import type { Harness } from "../../harness/types.js";
import type { HarnessFactory } from "../../kernel/launch.js";
import type { ModelCatalog } from "../../kernel/preflight.js";
import type { PriceSource } from "../../kernel/openrouter.js";
import type { DrainController } from "../../kernel/signals.js";

export interface ParsedArgs {
  command?: string;
  repo: string;
  goal?: string;
  iterations?: number;
  planCheckRounds?: number;
  wallMinutes?: number;
  usd?: number;
  subscriptionUse?: number;
  onInfra?: "stop" | "wait-and-retry";
  stopFile?: string;
  /** `factory records --iteration <n>`: one iteration only. */
  iteration?: number;
  runConfig?: string;
  /** Rotation policy file (`factory validate --policy <file>`, `factory rotate`). */
  policy?: string;
  /** Rotation journal file (`factory rotate propose/render/record --journal <LOG.md>`). */
  journal?: string;
  /** Run pre-flight leg probes (`factory rotate render --probe`). */
  probe?: boolean;
  /** Launch run id (`factory rotate record --launch <runId>`). */
  launch?: string;
  /** Target directory (`factory rotate fixture multirepo --dir <path>`). */
  dir?: string;
  pinGateOverride?: string;
  /** `factory accept-sync-drop --task <slug>`. */
  task?: string;
  /** `factory accept-sync-drop --merge <commit>`. */
  merge?: string;
  /** `factory accept-sync-drop --reason <text>`. */
  reason?: string;
  /** `factory accept-sync-drop --repo-name <name>`. */
  repoName?: string;
  intent?: string;
  file?: string;
  /** Positional arguments after the command's file, when any were given. */
  extra?: string[];
  /** `factory validate` step override, `factory records --step <id>`. */
  step?: string;
  /** `factory records --role <role>`: the step's current configured prompt role. */
  role?: string;
  /** `factory records --cause <kind>`: the record cause kind. */
  cause?: string;
  /** `factory since --since <seq|timestamp>`: the window's inclusive bound. */
  since?: string;
  /** Output directory for `factory schemas`. */
  out?: string;
  /** `--yaml`: print the status snapshot as YAML. */
  yaml?: boolean;
  /** The lowest level the CLI prints; defaults to info. */
  logLevel?: LogLevel;
  /** `factory status --json` prints the derived snapshot; `factory records --json` prints a JSON array. */
  json?: boolean;
  /** `factory prompts --dry-run`: render every prompt for the loaded config. */
  dryRun?: boolean;
  /** `factory prompts --values <file>`: values file for rendering prompts. */
  values?: string;
  /** `factory validate --offline`: never fetch prices. */
  offline?: boolean;
  /** `factory canary --bigger`: add the bigger architect leg. */
  bigger?: boolean;
  /** `factory unpack --force`: overwrite existing destination files. */
  force?: boolean;
  /** `factory unpack --prompts-only`: copy only the shipped prompts tree. */
  promptsOnly?: boolean;
  /** `factory unpack --config-only`: copy only the shipped process config. */
  configOnly?: boolean;
  help: boolean;
  version: boolean;
}

export interface CliDeps {
  /** Ready harnesses (fake harness in tests); disables the real CLI checks. */
  harnesses?: Record<string, Harness>;
  harnessFactory?: HarnessFactory;
  modelCatalog?: ModelCatalog;
  binaries?: Record<string, string | undefined>;
  signals?: DrainController;
  /** Price cache and fetcher; undefined means the shared cache plus network. */
  priceSource?: PriceSource;
  /** Test seam for wait-and-retry infra sleep. */
  sleep?: (ms: number) => Promise<void>;
  /** Test seam for the launch-bound clock. */
  now?: () => number;
}

/** One value-taking CLI option and how its value lands in ParsedArgs. */
export interface ValueOptionSpec {
  type: "string";
  /** Long flag including its dashes, e.g. `--repo`. */
  flag: string;
  /** Single-letter alias without its dash. */
  short?: string;
  /** Placeholder shown in usage, e.g. `<path>`. */
  value: string;
  /** One line in the generated Options block. */
  description: string;
  /** Listed in the root Options block. */
  global?: boolean;
  /** Writes the value or throws the user-facing error for a bad one. */
  apply: (result: ParsedArgs, value: string) => void;
}

/** One boolean CLI option: a flag that carries no value. */
export interface BooleanOptionSpec {
  type: "boolean";
  flag: string;
  short?: string;
  value?: never;
  description: string;
  global?: boolean;
  apply: (result: ParsedArgs) => void;
}

export type OptionSpec = ValueOptionSpec | BooleanOptionSpec;

/** A command's use of one option. */
export interface CommandOption {
  option: OptionSpec;
  /** Placeholder for this command when it differs, e.g. `<file>`. */
  value?: string;
  /** Rendered without brackets in the command's synopsis. */
  required?: boolean;
}

/** One CLI command: its summaries, accepted options and help paragraph. */
export interface CommandSpec {
  name: string;
  /** One line in the root command list. */
  summary: string;
  options: readonly CommandOption[];
  /** Positional syntax shown after the command name, e.g. `<file | ->`. */
  positionals?: string;
  /** Subcommands under this command (e.g. `factory rotate <sub>`). */
  subcommands?: readonly CommandSpec[];
  /** Help paragraph under the synopsis. */
  description: string;
}

export type CommandHandler = (
  parsed: ParsedArgs,
  deps: CliDeps,
) => number | Promise<number>;
