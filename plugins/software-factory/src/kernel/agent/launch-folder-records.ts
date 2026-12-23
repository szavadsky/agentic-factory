/** Keeps the kernel records root out of a non-granted step's folder and wire. */

import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { hostOs } from "../../core/os/index.js";
import type { KernelRuntime } from "../types.js";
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

/** Spellings that name the root wherever they occur, longest first. */
function absoluteSpellings(recordsRoot: string): string[] {
  const spellings = new Set<string>();
  const add = (value: string): void => {
    spellings.add(value);
    spellings.add(hostOs().repoPath(value));
    spellings.add(JSON.stringify(value).slice(1, -1));
  };
  add(recordsRoot);
  add(path.resolve(recordsRoot));
  const home = segmentsBelow(os.homedir(), recordsRoot);
  if (home.length > 0) add(["~", ...home].join(path.sep));
  return [...spellings].sort((a, b) => b.length - a.length);
}

/**
 * Matches the root spelled relative to any of `bases`, with any `./` or `../`
 * prefix, as a whole path token: `.records/x`, not `store.records.dir`. A
 * root that reads as a plain word (`records`) is matched only as a path.
 */
function relativeSpellings(
  recordsRoot: string,
  bases: readonly string[],
): RegExp | undefined {
  const separator = String.raw`[\\/]+`;
  const prefix = String.raw`(?:\.{1,2}${separator})`;
  const alternatives = new Set<string>();
  for (const base of bases) {
    const segments = path
      .relative(base, path.resolve(recordsRoot))
      .split(path.sep);
    while (segments[0] === "..") segments.shift();
    const [first] = segments;
    if (!first) continue;
    const core = segments
      .map((segment) => segment.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
      .join(separator);
    alternatives.add(
      segments.length === 1 && !first.startsWith(".")
        ? `${prefix}+${core}|${core}(?=${separator})`
        : `${prefix}*${core}`,
    );
  }
  if (alternatives.size === 0) return undefined;
  const tokens = [...alternatives].sort((a, b) => b.length - a.length);
  return new RegExp(
    String.raw`(?<![\w.~\\/-])(?:${tokens.join("|")})(?![\w-]|\.\w)`,
    "g",
  );
}

/**
 * Replaces every spelling of `recordsRoot`, absolute or relative to one of
 * `bases`, in a text.
 */
export function recordsRootRedactor(
  recordsRoot: string,
  bases: readonly string[],
): (text: string) => string {
  const absolute = absoluteSpellings(recordsRoot);
  const relative = relativeSpellings(recordsRoot, bases);
  return (text) => {
    let redacted = text;
    for (const spelling of absolute) {
      redacted = redacted.split(spelling).join(REDACTED_RECORDS_ROOT);
    }
    return relative
      ? redacted.replace(relative, REDACTED_RECORDS_ROOT)
      : redacted;
  };
}

/** The records root this step must not see; empty when it may, or none exists. */
function withheldRoot(runtime: KernelRuntime, step: string): string {
  return runtime.configs.process.recordsGrant?.includes(step)
    ? ""
    : runtime.paths.recordsRoot;
}

/**
 * Where a step is told to write its outcome: the record's own file when the
 * step may see it, else a file in its step folder named for that record, so an
 * earlier turn's delivery is never read as this one's.
 */
export function presentedOutcomePath(
  runtime: KernelRuntime,
  step: string,
  recordOutcomePath: string,
  stepDir: string,
): string {
  const root = withheldRoot(runtime, step);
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
  options: Pick<
    LaunchFolderSessionOptions,
    "runtime" | "step" | "outcomePath" | "cwd"
  >,
  stepDir: string,
): { outcomePath: string; redact?: RecordsRedactor } {
  const { runtime, step, cwd } = options;
  const outcomePath = presentedOutcomePath(
    runtime,
    step,
    options.outcomePath,
    stepDir,
  );
  const root = withheldRoot(runtime, step);
  if (root === "") return { outcomePath };
  const { goalCheckout, goalDir, worktreeRoot, repoRoot } = runtime.paths;
  const redact = recordsRootRedactor(root, [
    cwd,
    goalCheckout,
    goalDir,
    worktreeRoot,
    repoRoot,
  ]);
  const copy = recordCopier(root, runtime.paths.recordsDir, stepDir, redact);
  return {
    outcomePath,
    redact: (text, files) => redact(files ? copy(text, files) : text),
  };
}
