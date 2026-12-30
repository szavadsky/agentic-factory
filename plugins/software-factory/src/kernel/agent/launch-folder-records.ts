/** Keeps the kernel records root out of a non-granted step's folder and wire. */

import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { hostOs } from "../../core/os/index.js";
import type { GoalPaths, KernelRuntime, ProcessConfig } from "../types.js";
import type {
  LaunchFolderSessionOptions,
  RecordsRedactor,
} from "./launch-folder-types.js";

/** Stands in for the records root wherever a non-granted step would name it. */
export const REDACTED_RECORDS_ROOT = "<records root withheld>";

/** The segments of `child` below `parent`; empty when it is not inside. */
function segmentsBelow(parent: string, child: string): string[] {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  if (rel === "" || path.isAbsolute(rel)) return [];
  const segments = rel.split(path.sep);
  return segments[0] === ".." ? [] : segments;
}

/** Replaces the literal absolute records root in a text; no other spelling. */
export function recordsRootRedactor(
  recordsRoot: string,
): (text: string) => string {
  return (text) => text.replaceAll(recordsRoot, REDACTED_RECORDS_ROOT);
}

/** What decides which steps see the records root. */
type RecordsAccess = {
  configs: { process: Pick<ProcessConfig, "recordsGrant"> };
  paths: Pick<GoalPaths, "recordsRoot">;
};

/** The records root this step must not see; empty when it may, or none exists. */
function withheldRoot(access: RecordsAccess, step: string): string {
  return access.configs.process.recordsGrant?.includes(step)
    ? ""
    : access.paths.recordsRoot;
}

/**
 * A kernel text as a `step` turn reads it: the records root replaced unless
 * the step may see it. A check that expects the turn to quote its input
 * compares against this form, so the prompt and the check both take it here.
 * Record references are not copied into the step folder: a quote may outlive it.
 */
export function presentedText(
  access: RecordsAccess,
  step: string,
): (text: string) => string {
  const root = withheldRoot(access, step);
  return root === "" ? (text) => text : recordsRootRedactor(root);
}

/**
 * Where a step is told to write its outcome: a file in its step folder named
 * for the record whenever the record outcome path sits under the records root,
 * so even a confined harness writes inside its working directory and an earlier
 * turn's delivery is never read as this one's. The kernel copies the outcome
 * into the record when the turn ends (or on recovery).
 */
export function presentedOutcomePath(
  runtime: Pick<KernelRuntime, "paths">,
  recordOutcomePath: string,
  stepDir: string,
): string {
  const root = runtime.paths.recordsRoot;
  if (root === "" || segmentsBelow(root, recordOutcomePath).length === 0)
    return recordOutcomePath;
  const key = createHash("sha256")
    .update(hostOs().repoPath(path.relative(root, recordOutcomePath)))
    .digest("hex")
    .slice(0, 12);
  return path.join(stepDir, "outcome", `${key}.yaml`);
}

/** Presented path when it exists or the record's does not; otherwise the record's. */
export function deliveredOutcomeFile(
  presented: string,
  recordOutcomePath: string,
): string {
  return fs.existsSync(presented) || !fs.existsSync(recordOutcomePath)
    ? presented
    : recordOutcomePath;
}

/** Every file at `source`: itself, or each file below it. */
function filesAt(source: string): string[] {
  if (!fs.statSync(source).isDirectory()) return [source];
  return fs
    .readdirSync(source, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.join(entry.parentPath, entry.name));
}

/**
 * Points each absolute reference into one of the goal's record directories at
 * a redacted copy in the step folder. Any other path under the root, the root
 * and record list included, is left for redaction.
 */
function recordCopier(
  recordsRoot: string,
  recordsDir: string,
  stepDir: string,
  redact: (text: string) => string,
): (text: string, files: Record<string, string>) => string {
  const root = path.resolve(recordsRoot).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const reference = new RegExp(String.raw`${root}(?:[\\/][\w.@+-]+)+`, "g");
  return (text, files) =>
    text.replace(reference, (match) => {
      // A sentence's full stop is not part of the file name.
      const source = match.replace(/\.+$/, "");
      const segments = segmentsBelow(recordsDir, source);
      if (!/^\d{5}-/.test(segments[0] ?? "") || !fs.existsSync(source))
        return match;
      for (const file of filesAt(source)) {
        const relative = path.posix.join(
          "records",
          ...segmentsBelow(recordsDir, file),
        );
        files[relative] = redact(fs.readFileSync(file, "utf8"));
      }
      return (
        path.join(stepDir, "records", ...segments) + match.slice(source.length)
      );
    });
}

/** The outcome path and content redactor for one step's launch folder. */
export function launchFolderRecords(
  options: Pick<LaunchFolderSessionOptions, "runtime" | "step" | "outcomePath">,
  stepDir: string,
): { outcomePath: string; redact?: RecordsRedactor } {
  const { runtime, step } = options;
  const outcomePath = presentedOutcomePath(
    runtime,
    options.outcomePath,
    stepDir,
  );
  const root = withheldRoot(runtime, step);
  if (root === "") return { outcomePath };
  const redact = recordsRootRedactor(root);
  const copy = recordCopier(root, runtime.paths.recordsDir, stepDir, redact);
  return {
    outcomePath,
    redact: (text, files) => redact(files ? copy(text, files) : text),
  };
}
