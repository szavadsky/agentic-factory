import path from "node:path";
import { readText } from "../records/io.js";
import { git } from "./exec.js";
import type { WorktreeConflicts } from "./types.js";

function hasMarkerPair(content: string): boolean {
  let lo = false;
  let hi = false;
  for (const line of content.split("\n")) {
    if (line.startsWith("<<<<<<< ")) lo = true;
    else if (line.startsWith(">>>>>>> ")) hi = true;
    if (lo && hi) return true;
  }
  return false;
}

/** Sorted unique paths from `git ls-files -z` records (`<meta>\t<path>`). */
function lsFilesPaths(stdout: string, unmergedStages: boolean): string[] {
  const paths = new Set<string>();
  if (!stdout) return [];
  for (const entry of stdout.split("\0")) {
    if (!entry) continue;
    const tab = entry.indexOf("\t");
    if (tab === -1) continue;
    if (unmergedStages) {
      const stage = entry.slice(0, tab).split(" ")[2];
      if (stage === "0") continue;
    }
    paths.add(entry.slice(tab + 1));
  }
  return [...paths].sort();
}

/**
 * Returns paths currently unmerged (conflict index stages), via -z ls-files.
 */
export async function unmergedFiles(wt: string): Promise<string[]> {
  const res = await git(wt, ["ls-files", "--unmerged", "-z"], {
    allowFail: true,
  });
  if (res.code !== 0) return [];
  return lsFilesPaths(res.stdout, true);
}

/** Tracked paths from `paths` whose worktree file carries a conflict marker pair. */
export async function conflictMarkerFiles(
  wt: string,
  paths: Iterable<string>,
): Promise<string[]> {
  const flagged: string[] = [];
  for (const file of new Set(paths)) {
    try {
      if (hasMarkerPair(await readText(path.join(wt, file))))
        flagged.push(file);
    } catch {
      // Unreadable/missing file: not marker-bearing.
    }
  }
  return flagged.sort();
}

/**
 * Unmerged index entries and tracked files carrying conflict markers across
 * the whole worktree, so markers committed by an earlier broken resolution
 * are caught even without a merge in flight.
 */
export async function worktreeConflicts(
  wt: string,
): Promise<WorktreeConflicts> {
  const res = await git(wt, ["ls-files", "-s", "-z"], { allowFail: true });
  if (res.code !== 0 || !res.stdout) return { unmerged: [], markers: [] };
  const unmerged = new Set<string>();
  const tracked = new Set<string>();
  for (const entry of res.stdout.split("\0")) {
    if (!entry) continue;
    const tab = entry.indexOf("\t");
    if (tab === -1) continue;
    const fields = entry.slice(0, tab).split(" ");
    const file = entry.slice(tab + 1);
    tracked.add(file);
    if (fields[2] !== "0") unmerged.add(file);
  }
  const candidates = [...tracked].filter((file) => !unmerged.has(file));
  const markers = await conflictMarkerFiles(wt, candidates);
  return { unmerged: [...unmerged].sort(), markers };
}

/** Human-readable conflict cause naming every path, empty when the tree is clean. */
export function worktreeConflictDetail(conflicts: WorktreeConflicts): string {
  const parts: string[] = [];
  if (conflicts.unmerged.length > 0)
    parts.push(`unmerged index entries: ${conflicts.unmerged.join(", ")}`);
  if (conflicts.markers.length > 0)
    parts.push(`files with conflict markers: ${conflicts.markers.join(", ")}`);
  return parts.join("; ");
}

/** A commit or merge refused because the worktree is conflicted or marker-laden. */
export class WorktreeConflictError extends Error {
  constructor(
    readonly action: "commit" | "merge",
    readonly conflicts: WorktreeConflicts,
  ) {
    super(
      `refusing to ${action} a worktree with ${worktreeConflictDetail(conflicts)}`,
    );
    this.name = "WorktreeConflictError";
  }
}

/**
 * Identifies files that are either unmerged or still contain git conflict markers.
 * Only the unmerged/merge-touched set is scanned, and a file counts as
 * marker-bearing only when it contains BOTH `<<<<<<<` and `>>>>>>>` lines,
 * so legitimate `=======` separator lines never flag a file.
 */
export async function hasConflictMarkers(wt: string): Promise<string[]> {
  const unmerged = await unmergedFiles(wt);
  const conflictedFiles = new Set<string>(unmerged);
  // Merge-touched set: paths differing between HEAD and MERGE_HEAD.
  const mhRes = await git(wt, ["rev-parse", "-q", "--verify", "MERGE_HEAD"], {
    allowFail: true,
  });
  if (mhRes.code === 0) {
    const diffRes = await git(
      wt,
      ["diff", "--name-only", "HEAD", "MERGE_HEAD"],
      {
        allowFail: true,
      },
    );
    if (diffRes.code === 0) {
      for (const f of diffRes.stdout
        .split("\n")
        .map((s) => s.trim())
        .filter(Boolean)) {
        conflictedFiles.add(f);
      }
    }
  }

  const stillUnmerged = new Set(unmerged);
  const markers = await conflictMarkerFiles(
    wt,
    [...conflictedFiles].filter((file) => !stillUnmerged.has(file)),
  );
  return [...new Set([...unmerged, ...markers])].sort();
}
