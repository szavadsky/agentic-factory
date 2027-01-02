/** Record end commit, fallback minimal end and sealing helpers. */

import fs from "node:fs";
import path from "node:path";
import { isENOENT } from "../../core/fs.js";
import { isJsonObject } from "../../core/json.js";
import { logger } from "../../core/logger.js";
import {
  readYaml,
  readYamlSync,
  writeYamlAtomic,
} from "../../core/records/io.js";
import { errorMessage } from "../../core/text.js";
import { makeCause } from "../cause.js";
import { withoutTestRuntimes } from "../test-runtimes.js";
import { OUTCOME_CONTRACT_VERSION } from "../types/outcome.js";
import type { RecordEnd, StepRecord } from "../types.js";
import { stripRecordIdentity } from "./record-identity.js";

/** The legacy single outcome file of a record directory. */
export const LEGACY_OUTCOME = "outcome.yaml";

/** The files the store owns in a record directory; nothing else is a record. */
const RECORD_FILES = ["started.yaml", LEGACY_OUTCOME, "end.yaml"] as const;

/**
 * Parsed records by absolute record directory, kept for the process: a record
 * with a committed `end.yaml` is sealed history (`record-seal`), so its parse
 * never changes again. Every dispatch pass lists the same directories; without
 * this each pass re-read and re-parsed the whole history.
 *
 * `unsealRecord` drops the entry for the kernel's own rewrite; `sealRecord`
 * drops it only when it actually changed a file mode, so re-sealing an already
 * sealed record keeps memory warm. A record read before its end lands is not
 * cached; the read after the seal caches it.
 */
export const sealedRecords = new Map<string, StepRecord>();

export function recordCacheKey(dir: string): string {
  return path.resolve(dir);
}

function forgetSealedRecord(dir: string): void {
  sealedRecords.delete(recordCacheKey(dir));
}

/**
 * A record file that is absent or torn reads as `undefined`: a torn write must
 * degrade to an orphan, never kill the launch. Any other error propagates.
 */
export async function readOptionalYaml(file: string): Promise<unknown> {
  try {
    return await readYaml(file);
  } catch (err) {
    if (
      isENOENT(err) ||
      (err instanceof Error && err.name === "YAMLParseError")
    )
      return undefined;
    throw err;
  }
}

/** Synchronous counterpart of {@link readOptionalYaml}. */
export function readOptionalYamlSync(file: string): unknown {
  try {
    return readYamlSync(file);
  } catch (err) {
    if (
      isENOENT(err) ||
      (err instanceof Error && err.name === "YAMLParseError")
    )
      return undefined;
    throw err;
  }
}

/** The absolute declared outcome file of a record directory, from started.yaml. */
export async function declaredOutcomeFile(
  dir: string,
): Promise<string | undefined> {
  const started = await readOptionalYaml(path.join(dir, "started.yaml"));
  return isJsonObject(started) && typeof started.outcomePath === "string"
    ? path.join(dir, started.outcomePath)
    : undefined;
}

/** Whether a file's write bit already matches `mode`; absent files need nothing. */
async function needsChmod(file: string, mode: number): Promise<boolean> {
  try {
    const stat = await fs.promises.stat(file);
    return ((stat.mode & 0o222) !== 0) !== ((mode & 0o222) !== 0);
  } catch (err) {
    // An outcome file is absent on a script step; the rest exist from start.
    if (isENOENT(err)) return false;
    throw err;
  }
}

/** Returns whether this file's mode changed. */
async function chmodRecordFile(file: string, mode: number): Promise<boolean> {
  if (!(await needsChmod(file, mode))) return false;
  try {
    await fs.promises.chmod(file, mode);
    return true;
  } catch (err) {
    if (isENOENT(err)) return false;
    throw err;
  }
}

/** Recursively chmod every file under `dir`. Returns whether any mode changed. */
async function chmodTree(dir: string, mode: number): Promise<boolean> {
  let entries: fs.Dirent[] = [];
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch (err) {
    if (isENOENT(err)) return false;
    throw err;
  }
  let changed = false;
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory())
      changed = (await chmodTree(fullPath, mode)) || changed;
    else changed = (await chmodRecordFile(fullPath, mode)) || changed;
  }
  return changed;
}

/** Every file under `outcome/` plus the record's own files and any declared outcome path. Returns whether any mode changed. */
async function chmodRecord(
  dir: string,
  mode: number,
  declared?: string,
): Promise<boolean> {
  let changed = false;
  for (const name of RECORD_FILES)
    changed = (await chmodRecordFile(path.join(dir, name), mode)) || changed;
  const outcomeDir = path.join(dir, "outcome");
  changed = (await chmodTree(outcomeDir, mode)) || changed;
  if (declared) changed = (await chmodRecordFile(declared, mode)) || changed;
  return changed;
}

/**
 * A record is history once `end.yaml` lands: its files are read-only, so a
 * resumed turn still holding the record's stale outcome path gets a write
 * error instead of rewriting it. Only the kernel reopens one, for a rewrite
 * it owns, and seals it again.
 */
export async function sealRecord(
  dir: string,
  declared?: string,
): Promise<void> {
  const changed = await chmodRecord(dir, 0o444, declared);
  if (changed) forgetSealedRecord(dir);
}

/** Reopen a sealed record for a kernel-owned rewrite; seal it after. */
export async function unsealRecord(
  dir: string,
  declared?: string,
): Promise<void> {
  await chmodRecord(dir, 0o644, declared);
  forgetSealedRecord(dir);
}

async function safeSealRecord(dir: string, declared?: string): Promise<void> {
  try {
    await sealRecord(dir, declared);
  } catch (err) {
    logger.warn(
      `[factory] record ${dir}: failed to seal record (${errorMessage(err)})`,
    );
  }
}

async function safeDeclaredOutcomeFile(
  dir: string,
): Promise<string | undefined> {
  try {
    return await declaredOutcomeFile(dir);
  } catch {
    return undefined;
  }
}

function minimalInfraEnd(err: unknown): RecordEnd & { endedAt: string } {
  const detail = errorMessage(err).trim() || "record finish failed";
  return {
    stop: { kind: "infra", cause: "crash", details: detail },
    ok: false,
    cause: makeCause("infra", detail),
    endedAt: new Date().toISOString(),
  };
}

/**
 * Commits `end.yaml` (and any outcome file on `finish`), falling back to a
 * minimal `infra` end if serialization or the primary write throws, and
 * always sealing in `finally`. If the fallback write also fails, logs loudly
 * and rethrows so next launch's recovery closes it while siblings stay clean.
 */
export async function commitRecordEnd(
  dir: string,
  end: RecordEnd,
  opts: {
    outcomePath?: string;
    writeOutcomeFile: boolean;
    filterChecks: boolean;
  },
): Promise<RecordEnd & { endedAt: string }> {
  const endPath = path.join(dir, "end.yaml");
  const sealTarget = opts.outcomePath ?? (await safeDeclaredOutcomeFile(dir));
  try {
    try {
      await unsealRecord(dir, sealTarget);
      const { cleaned } = stripRecordIdentity(end);
      // Stamp the outcome contract version on newly written records so the
      // schema gate distinguishes them from unversioned legacy records.
      const versioned: RecordEnd =
        cleaned.outcome !== undefined && cleaned.outcome.version === undefined
          ? {
              ...cleaned,
              outcome: {
                version: OUTCOME_CONTRACT_VERSION,
                ...cleaned.outcome,
              },
            }
          : cleaned;
      // Per-test runtime maps are kept only for steps that run tests.
      const settledEnd =
        !opts.filterChecks || !versioned.checks
          ? versioned
          : { ...versioned, checks: withoutTestRuntimes(versioned.checks) };
      if (opts.writeOutcomeFile && opts.outcomePath && settledEnd.outcome) {
        await writeYamlAtomic(opts.outcomePath, settledEnd.outcome);
      }
      const ended = { ...settledEnd, endedAt: new Date().toISOString() };
      await writeYamlAtomic(endPath, ended);
      return ended;
    } catch (primaryErr) {
      const message = errorMessage(primaryErr);
      logger.warn(
        `[factory] record ${dir}: finish failed (${message}); writing minimal infra end`,
      );
      const fallback = minimalInfraEnd(primaryErr);
      try {
        await writeYamlAtomic(endPath, fallback);
      } catch (fallbackErr) {
        logger.warn(
          `[factory] record ${dir}: minimal infra end write also failed (${errorMessage(fallbackErr)}); original error: ${message}`,
        );
        if (fallbackErr instanceof Error && fallbackErr.cause === undefined)
          fallbackErr.cause = primaryErr;
        throw fallbackErr;
      }
      return fallback;
    }
  } finally {
    await safeSealRecord(dir, sealTarget);
  }
}
