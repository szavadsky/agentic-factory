/** Factory-owned acpx home cleanup: prune their stores, then drop unused old homes. */

import fs from "node:fs";
import path from "node:path";
import { isENOENT } from "../../core/fs.js";
import { removeTree } from "../../core/fs-retry.js";

async function storeIsEmpty(
  sessionsDir: string,
  fail: (file: string, err: unknown) => void,
): Promise<boolean> {
  try {
    return (await fs.promises.readdir(sessionsDir)).length === 0;
  } catch (err) {
    if (isENOENT(err)) return true;
    fail(sessionsDir, err);
    return false;
  }
}

async function configOlderThan(
  file: string,
  cutoffMs: number,
  fail: (file: string, err: unknown) => void,
): Promise<boolean> {
  let stat: fs.Stats;
  try {
    stat = await fs.promises.lstat(file);
  } catch (err) {
    if (!isENOENT(err)) fail(file, err);
    return false;
  }
  return stat.isFile() && stat.mtimeMs < cutoffMs;
}

/**
 * Prunes every factory-owned home's session store, then removes a home whose
 * store is empty and whose config is older than the cutoff. A home with a
 * live session is never touched.
 */
export async function pruneFactoryAcpxHomes(
  homesDir: string,
  options: {
    cutoffMs: number;
    fail: (file: string, err: unknown) => void;
    pruneStore: (sessionsDir: string) => Promise<{ active: boolean }>;
  },
): Promise<number> {
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(homesDir, { withFileTypes: true });
  } catch (err) {
    if (!isENOENT(err)) options.fail(homesDir, err);
    return 0;
  }
  let removed = 0;
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const home = path.join(homesDir, entry.name);
    const homeStore = path.join(home, ".acpx", "sessions");
    const { active } = await options.pruneStore(homeStore);
    if (active) continue;
    if (!(await storeIsEmpty(homeStore, options.fail))) continue;
    const configFile = path.join(home, ".acpx", "config.json");
    if (!(await configOlderThan(configFile, options.cutoffMs, options.fail))) {
      continue;
    }
    try {
      await removeTree(home);
    } catch (err) {
      if (!isENOENT(err)) options.fail(home, err);
      continue;
    }
    removed += 1;
  }
  return removed;
}
