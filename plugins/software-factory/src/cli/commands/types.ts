/** Public result shapes of the goal, steer and validation commands. */

import type { PinGate } from "../../kernel/preflight/types.js";
import type { PriceSource } from "../../kernel/openrouter.js";
import type { ProcessConfig, State } from "../../kernel/types.js";
import type { SinceReport } from "../../kernel/since-types.js";

export interface InitResult {
  goalDir: string;
  repoConfig: string;
  repoConfigCreated: boolean;
  intentPath: string;
  intentCreated: boolean;
}

export interface StatusResult {
  goal: string;
  state: State;
  lastSummary?: string;
  goalDir: string;
  /** Preflight probe warnings the launches recorded, oldest first. */
  preflightWarnings: string[];
  /** Record-store warnings derived now: one line per seq several records share. */
  recordWarnings: string[];
  /** Pin warnings derived now for self-build repos (e.g. red latest promotion). */
  pinWarnings: string[];
  /** The derived status JSON text `factory status --json` prints; set when asked. */
  statusJson?: string;
  /** The same snapshot as YAML; set when `--yaml` asked for it. */
  statusYaml?: string;
}

/** `factory records` filters; absent fields match every record. */
export interface RecordQuery {
  step?: string;
  role?: string;
  /** A typed cause kind; the query refuses a value the schema does not know. */
  cause?: string;
  iteration?: number;
}

export interface StatusOptions {
  json?: boolean;
  yaml?: boolean;
  /**
   * Price cache and fetcher for a derived snapshot: `--json` always derives;
   * `--yaml` derives only without a stored snapshot.
   */
  priceSource?: PriceSource;
  /** Names the run layer whose records root status reads. */
  runConfig?: string;
}

/** `factory since` options; `since` is a record seq or an ISO timestamp. */
export interface SinceOptions {
  since?: string;
  /** Run config naming the live roots; defaults to the repo's run layer. */
  runConfig?: string;
}

/** `factory since` result: the report derived from the goal's records. */
export interface SinceResult {
  goal: string;
  report: SinceReport;
}

export type SteerSource = { text: string; source: string };

/** The step and contract facts a record directory's started.yaml names. */
export interface StartedMeta {
  step: string;
  seq: number;
  architect?: string;
  slug?: string;
  revision?: number;
  iteration?: number;
  standaloneUpscope?: boolean;
}

export interface ValidateFileOptions {
  /** Flow step the outcome is given for; overrides started.yaml's step. */
  step?: string;
  /** Repo root fallback when the file lives outside any repo. */
  repo?: string;
  /** Names the run layer explicitly, including differently named files. */
  runConfig?: string;
  /** Names the rotation policy explicitly, including differently named files. */
  policy?: string;
  /** A launch folder's facts file: judges an outcome as the kernel will. */
  acceptance?: string;
  /** Process default file for the merged process config; defaults to the shipped one. */
  processDefaultPath?: string;
  /** Price cache and fetcher for the run config's model coverage check. */
  priceSource?: PriceSource;
  /** Never fetch prices; an empty cache skips the coverage check with a warning. */
  offline?: boolean;
}

export interface ValidateResult {
  findings: string[];
  /** Checks that were skipped or downgraded; they do not fail validation. */
  warnings?: string[];
  /** Invocation-narrowing violations; they do not fail validation. */
  advisories?: string[];
  /** No `--step` and no `--acceptance`: only step-independent checks ran. */
  stepIndependent?: boolean;
}

/** One schema-enforced file kind `factory validate` recognizes, by path. */
export type ValidateKind =
  | "task"
  | "class"
  | "outcome"
  | "hold"
  | "repo"
  | "run"
  | "process"
  | "infra"
  | "policy";

/** One schema-enforced file for the checks `validate` and the schema gate share. */
export interface FileCheckInput {
  /** Absolute path; every finding names it. */
  file: string;
  text: string;
  kind: ValidateKind;
  /** Task types and flows; read only by the task check. */
  process: () => Pick<ProcessConfig, "taskTypes" | "flows">;
  /** Flow existence is a config check `validate` runs; a tree walk stops at the graph. */
  flows: boolean;
  /** Repository the operator names; its harness profiles apply to a run config outside it. */
  repo?: string;
}

/** A directory's task findings, and the files that parsed for the gate's valid count. */
export interface TaskDirFindings {
  findings: string[];
  checked: number;
}

/** Result of one synchronous command run. */
export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** One verdict per declared gate, in the pin record's shape. */
export type GateVerdicts = Record<
  Exclude<keyof PinGate, "rev" | "at">,
  PinGate["typecheck"]
>;

export interface PromoteOptions {
  /** Repo root of the tree running promote. */
  repo: string;
  /** Commitment to promote; defaults to HEAD. */
  rev?: string;
  env?: NodeJS.ProcessEnv;
}

/** Aggregates of one harness JSONL event log, as the old jq pipes printed. */
export interface LogSummary {
  session: string;
  steps: number;
  toolCalls: number;
  errors: unknown[];
  finalText: string;
}

export interface DispatchOptions {
  /** Repo root of the checkout running dispatch. */
  root: string;
  /** Assignment name; usage and exit 1 when missing. */
  name?: string;
  /** Model; `$FACTORY_DISPATCH_MODEL` when missing. */
  model?: string;
  env?: NodeJS.ProcessEnv;
  /** Overrides the clock, for deterministic log names in tests. */
  now?: Date;
}

export interface ShakedownMakeRepoOptions {
  /** Destination directory to initialize; must not already exist. */
  dest: string;
  env?: NodeJS.ProcessEnv;
}

export interface ShakedownRunOptions {
  /** Directory containing `intent.md`, with `../run/self.yaml` beside it. */
  shakedownDir: string;
  /** Target repository directory; defaults to `~/.local/share/factory/shakedown/kv-<stamp>`. */
  target?: string;
  env?: NodeJS.ProcessEnv;
  /** Overrides the clock, for deterministic target directory names in tests. */
  now?: Date;
}
