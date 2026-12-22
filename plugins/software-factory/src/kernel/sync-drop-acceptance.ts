/**
 * Operator acceptance for a specific dropped-sync verdict: bound to the task
 * slug, the exact sync merge commit, the affected path(s) and an optional
 * multi-repo name, with a required reason recorded in the append-only store
 * and surfaced in `status`.
 */

import { makeCause } from "./cause.js";
import { scriptMeta } from "./record.js";
import type { StatusAcceptedSyncDrop } from "./status-types.js";
import { recordPath } from "./store.js";
import type {
  AcceptSyncDropInput,
  AcceptedSyncDrop,
  ArtifactStore,
  StepRecord,
} from "./types.js";

/** Step name of the script record written when an operator accepts a dropped sync change. */
export const SYNC_DROP_ACCEPTED_STEP = "sync-drop-accepted";

function normalizeInput(input: AcceptSyncDropInput): {
  iteration: number;
  slug: string;
  entry: AcceptedSyncDrop;
} {
  const slug = input.slug.trim();
  if (!slug) throw new Error("accept-sync-drop requires a task slug");
  const merge = input.merge.trim();
  if (!/^[0-9a-f]{40,64}$/i.test(merge)) {
    throw new Error(
      `accept-sync-drop requires a full merge commit hash, got "${input.merge}"`,
    );
  }
  // Preserve exact Git path bytes (including leading/trailing whitespace).
  const paths = [...new Set(input.paths.filter((p) => p.length > 0))].sort();
  if (paths.length === 0) {
    throw new Error("accept-sync-drop requires at least one path");
  }
  const reason = input.reason.trim();
  if (!reason) throw new Error("accept-sync-drop requires a reason");
  const repo = input.repo?.trim() || undefined;
  return {
    iteration: input.iteration,
    slug,
    entry: {
      merge: merge.toLowerCase(),
      paths,
      reason,
      ...(repo !== undefined ? { repo } : {}),
    },
  };
}

/** Appends a `sync-drop-accepted` record binding a reason to one merge commit's dropped paths. */
export async function recordAcceptedSyncDrop(
  store: ArtifactStore,
  input: AcceptSyncDropInput,
): Promise<StepRecord> {
  const { iteration, slug, entry } = normalizeInput(input);
  const shown =
    entry.paths.length > 20
      ? `${entry.paths.slice(0, 20).join(", ")}, +${entry.paths.length - 20} more`
      : entry.paths.join(", ");
  const scope = entry.repo ? ` in repo ${entry.repo}` : "";
  return store.appendRecord(
    scriptMeta(iteration, SYNC_DROP_ACCEPTED_STEP, { slug }),
    {
      ok: true,
      commit: entry.merge,
      cause: makeCause(
        "note",
        `accepted dropped sync path(s) at ${entry.merge.slice(0, 10)}${scope}: ${shown}. Reason: ${entry.reason}`,
      ),
      acceptedSyncDrop: entry,
    },
  );
}

/** Accepted merge-commit -> path set for one task (and repo when multi-repo). */
export function acceptedSyncDropsForTask(
  records: readonly StepRecord[],
  slug: string,
  repo?: string,
): Map<string, Set<string>> {
  const accepted = new Map<string, Set<string>>();
  for (const record of records) {
    if (
      record.step !== SYNC_DROP_ACCEPTED_STEP ||
      record.ok !== true ||
      record.slug !== slug ||
      record.acceptedSyncDrop === undefined
    ) {
      continue;
    }
    const entry = record.acceptedSyncDrop;
    if (repo !== undefined ? entry.repo !== repo : entry.repo !== undefined) {
      continue;
    }
    const merge = entry.merge.toLowerCase();
    let paths = accepted.get(merge);
    if (paths === undefined) {
      paths = new Set<string>();
      accepted.set(merge, paths);
    }
    for (const file of entry.paths) paths.add(file);
  }
  return accepted;
}

/** Every recorded accepted sync-drop entry, ordered by record seq for `status`. */
export function acceptedSyncDropEntries(
  records: readonly StepRecord[],
): StatusAcceptedSyncDrop[] {
  const entries: StatusAcceptedSyncDrop[] = [];
  for (const record of records) {
    if (
      record.step !== SYNC_DROP_ACCEPTED_STEP ||
      record.ok !== true ||
      !record.slug ||
      record.acceptedSyncDrop === undefined
    ) {
      continue;
    }
    const { merge, paths, reason, repo } = record.acceptedSyncDrop;
    entries.push({
      seq: record.seq,
      slug: record.slug,
      merge,
      paths: [...paths],
      reason,
      ...(repo !== undefined ? { repo } : {}),
      record: recordPath(record),
    });
  }
  return entries.sort((a, b) => a.seq - b.seq);
}
