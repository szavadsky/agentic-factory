/**
 * Durable failure-to-repair index: which repair task owns a failure, keyed by
 * the gate ledger's failure identity (gate plus test or fingerprint), and which
 * origin sources its brief already records. Lives beside the skip list so a
 * relaunch or another tree agrees on the one repair per failure.
 */
import path from "node:path";
import { z } from "zod";
import { KeyedMutex } from "../core/mutex.js";
import { CICD_REPAIR_INDEX_FILE } from "./cicd-repair-types.js";
import type { CicdRepairIndex } from "./cicd-repair-types.js";
import type { ArtifactStore } from "./types.js";

const repairIndexEntrySchema = z
  .object({
    repairSlug: z.string().min(1),
    keys: z.array(z.string().min(1)),
    sources: z.array(z.string().min(1)),
  })
  .strict();

const repairIndexSchema = z
  .object({
    version: z.literal(1),
    repairs: z.array(repairIndexEntrySchema),
  })
  .strict();

export function emptyRepairIndex(): CicdRepairIndex {
  return { version: 1, repairs: [] };
}

const indexMutex = new KeyedMutex();

/** Serializes read-modify-write of the goal's repair index within a process. */
export function withRepairIndexLock<T>(
  goalDir: string,
  work: () => Promise<T>,
): Promise<T> {
  return indexMutex.runExclusive(path.resolve(goalDir), work);
}

export async function readRepairIndex(
  store: ArtifactStore,
): Promise<CicdRepairIndex> {
  const raw = await store.readFile(CICD_REPAIR_INDEX_FILE);
  if (raw === null || raw.trim() === "") return emptyRepairIndex();
  const parsed = repairIndexSchema.safeParse(JSON.parse(raw));
  return parsed.success ? parsed.data : emptyRepairIndex();
}

export async function writeRepairIndex(
  store: ArtifactStore,
  index: CicdRepairIndex,
): Promise<void> {
  await store.writeFile(
    CICD_REPAIR_INDEX_FILE,
    `${JSON.stringify(index, null, 2)}\n`,
  );
}
