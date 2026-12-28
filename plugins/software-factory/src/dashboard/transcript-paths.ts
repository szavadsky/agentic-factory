/** Stable transcript ids and path layout shared by record and transcript views. */

import path from "node:path";

function relativeInside(root: string, file: string): string | undefined {
  const rel = path.relative(root, file);
  if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel))
    return undefined;
  return rel.split(path.sep).join("/");
}

/**
 * Stable id for a transcript file: `<launchId>/<harness>/<session>` for the
 * sessions store layout, else `record-<recordId>` when referenced by a record,
 * else a normalized relative path. Ids never contain the host's absolute path.
 */
export function transcriptIdForPath(
  filePath: string,
  sessionsDir: string | undefined,
  recordId?: string,
): string {
  if (sessionsDir !== undefined) {
    const rel = relativeInside(
      path.resolve(sessionsDir),
      path.resolve(filePath),
    );
    if (rel !== undefined) {
      const segments = rel.split("/");
      if (
        segments.length === 5 &&
        segments[1] === "acpx" &&
        segments[3] === "transcripts" &&
        segments[4]!.endsWith(".ndjson")
      ) {
        return `${segments[0]}/${segments[2]}/${segments[4]!.slice(0, -".ndjson".length)}`;
      }
      return rel.replace(/\.ndjson$/, "");
    }
  }
  if (recordId !== undefined) return `record-${recordId}`;
  return path.basename(filePath, ".ndjson");
}
