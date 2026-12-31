/** Identity, paths and prepared content shapes of a turn's launch folder. */

import type { AcceptanceFacts } from "../acceptance/types.js";
import type {
  DeliverableTarget,
  InvocationSchemaContract,
} from "../invocation-schema-types.js";
import type { PromptLibrary } from "../prompts.js";
import type { KernelRuntime, RecordStart } from "../types.js";

/** Directory under the working directory holding every launch folder. */
export const LAUNCH_FOLDERS_DIR = ".folders";

/** What a launch folder belongs to: one session owner, or one task step. */
export type LaunchFolderIdentity =
  | {
      kind: "architect";
      goal: string;
      /** `main` or the epic id whose subarchitect session the step shares. */
      owner: string;
    }
  | {
      kind: "task";
      goal: string;
      slug: string;
      step: string;
    }
  | {
      kind: "step";
      goal: string;
      step: string;
      /** `main` or the epic whose goal-level turn this is. */
      scope: string;
    };

/** One rendered ask with the prepared context files it needs. */
export interface PreparedFolderAsk {
  instruction: string;
  /** Step-relative files: `validate.ts` and `context/<name>.md`. */
  files: Record<string, string>;
}

/** One referenced file changed since the owner's last delivered launch. */
export interface ReferencedChange {
  /** Absolute path of the referenced file. */
  path: string;
  /** Unified diff from the delivered content to the current one. */
  diff: string;
}

/** Metadata a turn contributes to its launch folder's manifest. */
export type LaunchFolderMeta = Pick<
  RecordStart,
  "iteration" | "slug" | "round" | "revision" | "architect" | "base"
>;

/** Identity, path and content of one prepared turn folder. */
export interface LaunchFolderSessionOptions {
  runtime: KernelRuntime;
  identity: LaunchFolderIdentity;
  step: string;
  promptName: string;
  /** Record outcome path; paths under the records root are mapped into the step folder instead. */
  outcomePath: string;
  cwd: string;
  meta: LaunchFolderMeta;
  /** Git HEAD of the working directory at prepare time, when readable. */
  head?: string;
  library: PromptLibrary;
  /** The turn's acceptance facts `validate.ts` judges the outcome with. */
  facts?: AcceptanceFacts;
  /** Resolved invocation contract governing the per-invocation YAML schemas. */
  invocationContract?: InvocationSchemaContract;
  /** Non-outcome deliverable paths/directories `validate.ts` checks when run without args. */
  deliverableTargets?: readonly DeliverableTarget[];
}

/** The pinned CLI invocation a launch folder's validation script forwards to. */
export interface ValidationArgv {
  execPath: string;
  args: string[];
}

/** Optional step outcome and deliverable targets checked by `validate.ts` without args. */
export interface ValidationScriptOptions {
  step?: string;
  /** The turn's acceptance facts file; it supersedes `step`. */
  acceptancePath?: string;
  outcomePath?: string;
  deliverables?: readonly DeliverableTarget[];
}

/** One artifact body's derived context-file path and summary variables. */
export interface PreparedContextVarSpec {
  artifact: string;
  path: string;
  summary?: string;
}

/**
 * Replaces the records root in a text. Given `files`, a named record file or
 * record directory is also copied into it (step-folder relative) and the text
 * points at the copy, so a step keeps what its ask hands it.
 */
export type RecordsRedactor = (
  text: string,
  files?: Record<string, string>,
) => string;
