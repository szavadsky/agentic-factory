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
import type {
  CicdRepairFailure,
  CicdRepairIndex,
} from "./cicd-repair-types.js";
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

const persistedFailureKeysMarkerPattern =
  /^<!-- cicd-repair-keys: ([A-Za-z0-9_-]+) -->$/;

export function persistedFailureKeys(body: string): string[] | undefined {
  const lines = body.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const encoded = persistedFailureKeysMarkerPattern.exec(
      lines[i]?.trim() ?? "",
    )?.[1];
    if (!encoded) continue;
    try {
      const decoded: unknown = JSON.parse(
        Buffer.from(encoded, "base64url").toString("utf8"),
      );
      if (
        !Array.isArray(decoded) ||
        !decoded.every(
          (value): value is string =>
            typeof value === "string" && value.length > 0,
        )
      ) {
        return undefined;
      }
      return decoded;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

export function withPersistedFailureKeys(
  body: string,
  keys: readonly string[],
): string {
  const withoutMarkers = body
    .split("\n")
    .filter((line) => {
      const trimmed = line.trim();
      return !(
        trimmed.startsWith("<!-- cicd-repair-keys:") && trimmed.endsWith("-->")
      );
    })
    .join("\n");
  const encoded = Buffer.from(
    JSON.stringify([...new Set(keys)]),
    "utf8",
  ).toString("base64url");
  return `${withoutMarkers.trimEnd()}\n\n<!-- cicd-repair-keys: ${encoded} -->\n`;
}

export function sameFailureKeys(
  persisted: readonly string[] | undefined,
  keys: readonly string[],
): boolean {
  if (!persisted || persisted.length !== keys.length) return false;
  return (
    keys.every((key) => persisted.includes(key)) &&
    persisted.every((key) => keys.includes(key))
  );
}

export function failureKeys(failures: readonly CicdRepairFailure[]): string[] {
  const keys = new Set<string>();
  for (const failure of failures) {
    const prefix = failure.repo ? `${failure.repo}\u0000` : "";
    if (failure.test) {
      keys.add(`${prefix}${failure.gate}\u0000test\u0000${failure.test}`);
    }
    if (failure.fingerprint) {
      keys.add(
        `${prefix}${failure.gate}\u0000fingerprint\u0000${failure.fingerprint}`,
      );
    }
  }
  return [...keys];
}

export function updateRepairEntry(
  index: CicdRepairIndex,
  repairSlug: string,
  keys: readonly string[],
  source: string,
): boolean {
  let changed = false;
  const keySet = new Set(keys);
  for (const entry of index.repairs) {
    if (entry.repairSlug === repairSlug) continue;
    const before = entry.keys.length;
    entry.keys = entry.keys.filter((key) => !keySet.has(key));
    if (entry.keys.length !== before) changed = true;
  }
  const beforeCount = index.repairs.length;
  index.repairs = index.repairs.filter(
    (entry) => entry.repairSlug === repairSlug || entry.keys.length > 0,
  );
  if (index.repairs.length !== beforeCount) changed = true;

  let entry = index.repairs.find((e) => e.repairSlug === repairSlug);
  if (!entry) {
    entry = { repairSlug, keys: [], sources: [] };
    index.repairs.push(entry);
    changed = true;
  }
  for (const key of keys) {
    if (!entry.keys.includes(key)) {
      entry.keys.push(key);
      changed = true;
    }
  }
  if (!entry.sources.includes(source)) {
    entry.sources.push(source);
    changed = true;
  }
  return changed;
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
