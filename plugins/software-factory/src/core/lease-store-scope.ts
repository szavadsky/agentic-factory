/** Repository scope resolution for the machine-wide lease store. */

import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { canonicalPath, isENOENT } from "./fs.js";

function resolveGitCommonDir(repoRoot: string): string | undefined {
  const dotGit = path.join(repoRoot, ".git");
  let stat: fs.Stats;
  try {
    stat = fs.statSync(dotGit);
  } catch (err) {
    if (isENOENT(err)) return undefined;
    throw err;
  }
  if (stat.isDirectory()) return canonicalPath(dotGit);
  let text: string;
  try {
    text = fs.readFileSync(dotGit, "utf8");
  } catch (err) {
    if (isENOENT(err)) return undefined;
    throw err;
  }
  const match = /^gitdir:\s*(.+)$/m.exec(text);
  if (!match?.[1]) return undefined;
  const gitDir = path.resolve(repoRoot, match[1].trim());
  try {
    const common = fs
      .readFileSync(path.join(gitDir, "commondir"), "utf8")
      .trim();
    return canonicalPath(path.resolve(gitDir, common));
  } catch (err) {
    if (!isENOENT(err)) throw err;
    return canonicalPath(gitDir);
  }
}

/**
 * Stable scope key for semaphores declared by a repository so all linked
 * worktrees and launches of that repo share one limit while other repos stay
 * isolated.
 */
export function repoLeaseScope(repoRoot: string): string {
  const common = resolveGitCommonDir(repoRoot);
  const canonical = common ?? canonicalPath(repoRoot);
  const label =
    common !== undefined && path.basename(canonical) === ".git"
      ? path.basename(path.dirname(canonical))
      : path.basename(canonical);
  const digest = createHash("sha256")
    .update(canonical)
    .digest("hex")
    .slice(0, 8);
  return `repo:${label}-${digest}`;
}
