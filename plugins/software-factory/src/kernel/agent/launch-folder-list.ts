/** Listing a goal's launch folders and parsing their manifest identities. */

import fs from "node:fs";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import type { GoalPaths } from "../types.js";
import {
  goalNameOf,
  goalSegmentOf,
  launchFoldersRoot,
  launchIdentityKey,
} from "./launch-folder.js";
import type { LaunchFolderIdentity } from "./launch-folder-types.js";

/** Directory holding one goal's launch folders under `.folders/<goal>/`. */
export function goalLaunchFoldersDir(
  paths: Pick<GoalPaths, "worktreeRoot" | "goalDir">,
): string {
  return path.join(
    launchFoldersRoot(paths),
    goalSegmentOf(goalNameOf(paths.goalDir)),
  );
}

function parseFolderIdentity(
  raw: unknown,
  goal: string,
): LaunchFolderIdentity | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const identity = (raw as { identity?: unknown }).identity;
  if (typeof identity !== "object" || identity === null) return undefined;
  const record = identity as Record<string, unknown>;
  if (record.goal !== goal) return undefined;
  if (
    record.kind === "task" &&
    typeof record.slug === "string" &&
    record.slug !== "" &&
    typeof record.step === "string" &&
    record.step !== ""
  ) {
    return { kind: "task", goal, slug: record.slug, step: record.step };
  }
  if (
    record.kind === "architect" &&
    typeof record.owner === "string" &&
    record.owner !== ""
  ) {
    return { kind: "architect", goal, owner: record.owner };
  }
  if (
    record.kind === "step" &&
    typeof record.step === "string" &&
    record.step !== "" &&
    typeof record.scope === "string" &&
    record.scope !== ""
  ) {
    return { kind: "step", goal, step: record.step, scope: record.scope };
  }
  return undefined;
}

/**
 * Lists this goal's launch folders whose manifests name a valid owner for
 * this goal and hash back to the folder's own directory name.
 */
export function listGoalLaunchFolders(
  paths: Pick<GoalPaths, "worktreeRoot" | "goalDir">,
): { folderPath: string; identity: LaunchFolderIdentity }[] {
  const goal = goalNameOf(paths.goalDir);
  const root = goalLaunchFoldersDir(paths);
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const found: { folderPath: string; identity: LaunchFolderIdentity }[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const folderPath = path.join(root, entry.name);
    let parsed: unknown;
    try {
      parsed = parseYaml(
        fs.readFileSync(path.join(folderPath, "manifest.yaml"), "utf8"),
      );
    } catch {
      continue;
    }
    const identity = parseFolderIdentity(parsed, goal);
    if (identity === undefined) continue;
    if (launchIdentityKey(identity) !== entry.name) continue;
    found.push({ folderPath, identity });
  }
  return found.sort((a, b) => a.folderPath.localeCompare(b.folderPath));
}
