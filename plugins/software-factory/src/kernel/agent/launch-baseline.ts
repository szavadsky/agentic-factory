/**
 * Kernel-held baseline of the mutable files each launch-folder owner was last
 * delivered by reference, under `<recordsDir>/launch-baselines/`. It outlives
 * the disposable folder and is never named to an agent, so a resume diffs from
 * what the owner actually received, across folder loss and interrupted
 * launches. Task owners are grouped by slug and reclaimed with the task,
 * goal-level owners with the goal.
 */

import fs from "node:fs";
import path from "node:path";
import { isENOENT } from "../../core/fs.js";
import { unifiedDiff } from "../intent-diff.js";
import { planListPaths } from "../plan-file.js";
import { writeTextSync } from "../../core/atomic-write.js";
import type {
  LaunchFolderIdentity,
  ReferencedChange,
} from "./launch-folder-types.js";
import { artifactContextFile, isPlaceholderValue } from "./prepared-context.js";

const BASELINES_DIR = "launch-baselines";
const TASK_OWNERS_DIR = "tasks";
const GOAL_OWNERS_DIR = "goal";

/** Prompt variables naming one mutable file the agent reads by path. */
const REFERENCE_VARS = [
  "intent_path",
  "plan_path",
  "parent_plan_path",
  "task_path",
] as const;

/**
 * Prior-outcome evidence an ask references as a launch-folder context file.
 * The path is fixed per owner and step, so a resume diffs the body the file
 * carries; it is read from the variable because the file is written later.
 */
const OUTCOME_ARTIFACTS = [
  "dep_findings",
  "findings",
  "prior_concerns",
  "prior_findings",
  "technical_findings",
] as const;

/** File contents by absolute path. */
type Contents = Record<string, string>;

/** A file's text; an absent file reads as empty, so creation and removal diff. */
function readOrEmpty(file: string): string {
  try {
    return fs.readFileSync(file, "utf8");
  } catch (err) {
    if (isENOENT(err)) return "";
    throw err;
  }
}

function referencedFiles(vars: Readonly<Record<string, unknown>>): Set<string> {
  const files = new Set<string>();
  for (const name of REFERENCE_VARS) {
    const value = vars[name];
    if (typeof value === "string" && value !== "") files.add(value);
  }
  if (typeof vars.plans === "string") {
    for (const file of planListPaths(vars.plans)) files.add(file);
  }
  return files;
}

/** One turn's view of its owner's baseline: what changed, and when to advance it. */
export class LaunchBaseline {
  private readonly file: string;
  private readonly stored: Contents;
  /** The referenced files as this turn's asks point at them. */
  private readonly current: Contents = {};
  /** The plan an architect-session owner writes itself, when this turn has one. */
  private readonly ownPlan: string | undefined;
  private delivered = false;

  constructor(options: {
    recordsDir: string;
    identity: LaunchFolderIdentity;
    /** Stable digest of `identity`. */
    key: string;
    vars: Readonly<Record<string, unknown>>;
    /** Where this turn's context files live. */
    folderPath: string;
    step: string;
  }) {
    const { identity, vars } = options;
    this.file = path.join(
      options.recordsDir,
      BASELINES_DIR,
      ...(identity.kind === "task"
        ? [TASK_OWNERS_DIR, identity.slug]
        : [GOAL_OWNERS_DIR]),
      `${options.key}.json`,
    );
    const stored = readOrEmpty(this.file);
    this.stored = stored === "" ? {} : (JSON.parse(stored) as Contents);
    for (const file of referencedFiles(vars))
      this.current[file] = readOrEmpty(file);
    for (const artifact of OUTCOME_ARTIFACTS) {
      const body = vars[artifact];
      if (typeof body !== "string") continue;
      const file = artifactContextFile(
        options.folderPath,
        options.step,
        artifact,
      );
      this.current[file] = isPlaceholderValue(body) ? "" : body;
    }
    this.ownPlan =
      identity.kind === "architect" && typeof vars.plan_path === "string"
        ? vars.plan_path
        : undefined;
  }

  /** Diffs of the referenced files changed since the owner's last delivered launch. */
  changes(): ReferencedChange[] {
    const changes: ReferencedChange[] = [];
    for (const [file, content] of Object.entries(this.current)) {
      const before = this.stored[file];
      if (before === undefined || before === content) continue;
      changes.push({ path: file, diff: unifiedDiff(before, content, file) });
    }
    return changes;
  }

  /** The harness delivered an ask of this turn: the owner now holds these files. */
  readonly onDelivered = (): void => {
    if (this.delivered) return;
    this.delivered = true;
    this.save(this.current);
  };

  /**
   * At turn end, an architect-session owner also holds its own plan edits, so
   * its next diff shows only what others changed.
   */
  settle(): void {
    if (!this.delivered || this.ownPlan === undefined) return;
    const written = readOrEmpty(this.ownPlan);
    if (written === this.current[this.ownPlan]) return;
    this.current[this.ownPlan] = written;
    this.save(this.current);
  }

  /** Files this turn does not reference keep their last delivered content. */
  private save(files: Contents): void {
    const next = { ...this.stored, ...files };
    if (Object.keys(next).length === 0) return;
    writeTextSync(this.file, JSON.stringify(next));
  }
}

/** Drops one retired task's baselines. */
export function reclaimTaskBaseline(recordsDir: string, slug: string): void {
  fs.rmSync(path.join(recordsDir, BASELINES_DIR, TASK_OWNERS_DIR, slug), {
    recursive: true,
    force: true,
  });
}

/** Drops the baselines of every task `retired` names. */
export function reclaimRetiredBaselines(
  recordsDir: string,
  retired: (slug: string) => boolean,
): void {
  let slugs: string[];
  try {
    slugs = fs.readdirSync(
      path.join(recordsDir, BASELINES_DIR, TASK_OWNERS_DIR),
    );
  } catch (err) {
    if (isENOENT(err)) return;
    throw err;
  }
  for (const slug of slugs.filter(retired)) {
    reclaimTaskBaseline(recordsDir, slug);
  }
}

/** Drops every baseline of a goal whose owners are all retired. */
export function reclaimGoalBaselines(recordsDir: string): void {
  fs.rmSync(path.join(recordsDir, BASELINES_DIR), {
    recursive: true,
    force: true,
  });
}
