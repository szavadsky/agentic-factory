/** Seal accepted review files with the record and apply them once. */

import fs from "node:fs";
import path from "node:path";
import { makeCause } from "./cause.js";
import {
  executionReviewApplied,
  isCompletedExecutionReview,
  lastCompletedExecutionReview,
} from "./execution-review-records.js";
import { scriptMeta } from "./record.js";
import { EXECUTION_REVIEW_APPLY_STEP } from "./steps.js";
import type { KernelRuntime, StepRecord } from "./types.js";

function filesDir(runtime: KernelRuntime, record: StepRecord): string {
  return path.join(
    runtime.store.records.dir(record),
    "outcome",
    "execution-review",
  );
}

/** Stores the accepted task files inside the review's record directory. */
export async function storeExecutionReviewFiles(
  runtime: KernelRuntime,
  record: StepRecord,
  files: ReadonlyMap<string, string>,
): Promise<void> {
  if (files.size === 0) return;
  const dir = filesDir(runtime, record);
  fs.mkdirSync(dir, { recursive: true });
  for (const [slug, text] of [...files.entries()].sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    fs.writeFileSync(path.join(dir, `${slug}.md`), text, "utf8");
  }
}

/** Reads the accepted task files stored with a review record. */
export function readExecutionReviewFiles(
  runtime: KernelRuntime,
  record: StepRecord,
): Map<string, string> {
  const files = new Map<string, string>();
  const dir = filesDir(runtime, record);
  let names: string[];
  try {
    names = fs.readdirSync(dir).filter((name) => name.endsWith(".md"));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return files;
    throw err;
  }
  for (const name of names.sort()) {
    files.set(
      name.slice(0, -".md".length),
      fs.readFileSync(path.join(dir, name), "utf8"),
    );
  }
  return files;
}

/**
 * Applies the latest accepted review if its apply mark is missing: writes its
 * sealed files to the live tasks, then appends the apply script record.
 * Idempotent.
 */
export async function applyPendingExecutionReview(
  runtime: KernelRuntime,
  records?: readonly StepRecord[],
): Promise<boolean> {
  const all = records ?? (await runtime.store.listRecords());
  const review = lastCompletedExecutionReview(all);
  if (review === undefined || !isCompletedExecutionReview(review)) return false;
  if (executionReviewApplied(all, review)) return false;
  const files = readExecutionReviewFiles(runtime, review);
  for (const [slug, text] of [...files.entries()].sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    await runtime.store.tasks.writeText(slug, text);
  }
  await runtime.store.appendRecord(
    scriptMeta(review.iteration, EXECUTION_REVIEW_APPLY_STEP, {
      round: review.round,
    }),
    { ok: true, cause: makeCause("note", "execution review applied") },
  );
  return true;
}
