/** Steer parsing, inbox scanning, posting and archive. */

import { createHash } from "node:crypto";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { isJsonObject } from "../../core/json.js";
import yaml from "yaml";
import { z } from "zod";
import type { ArtifactStore } from "../types.js";
import type { ScanOptions, Steer } from "./types.js";

const DEFAULT_SETTLE_MS = 50;
export const YAML_HOLD = /\.ya?ml$/i;

/** Hold owners the kernel's separate mode writes; steer ids must not shadow them. */
export const SEPARATE_HOLD_PREFIX = "separate-";

/** The concern a kernel hold file's owner name stands for, when it is one. */
export function separateHoldConcern(owner: string): string | undefined {
  return owner.startsWith(SEPARATE_HOLD_PREFIX)
    ? owner.slice(SEPARATE_HOLD_PREFIX.length)
    : undefined;
}

/** Hold-file shape: `{ slugs: string[], goal: boolean, closed?: string, closedAt?: string, closedSeq?: number }`, extras ignored; `closedSeq` is legacy and ignored. */
export const holdFileSchema = z.object({
  slugs: z.array(z.string()),
  goal: z.boolean(),
  closed: z.string().trim().min(1).optional(),
  closedAt: z.string().trim().min(1).optional(),
  closedSeq: z.number().int().nonnegative().optional(),
});

export function contentHash(text: string): string {
  return createHash("sha1")
    .update(text.replace(/\r\n/g, "\n"), "utf8")
    .digest("hex");
}

/** Leading `---` block and the text after it; a file without one is all text. */
const STEER_FRONTMATTER =
  /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)([\s\S]*)$/;

/**
 * A steer is free text; its only script-level metadata is the urgency flag,
 * the boundary hold (`at: boundary`), and the epic scope in optional leading
 * frontmatter. Malformed YAML is not metadata: the file is read as plain text
 * so a bad header can never wedge the inbox. A header with no recognized key is
 * prose too.
 */
function parseSteerText(raw: string): {
  urgent: boolean;
  at?: "boundary";
  epic?: string;
  text: string;
} {
  const match = STEER_FRONTMATTER.exec(raw);
  if (!match) return { urgent: false, text: raw };
  let meta: unknown;
  try {
    meta = yaml.parse(match[1] ?? "");
  } catch {
    return { urgent: false, text: raw };
  }
  // Frontmatter must carry a recognized key: prose can parse as a YAML mapping
  // (`Note: take your time.`), and stripping it would silently drop the line.
  if (!isJsonObject(meta)) {
    return { urgent: false, text: raw };
  }
  const record = meta as { urgent?: unknown; epic?: unknown; at?: unknown };
  const urgent = typeof record.urgent === "boolean" ? record.urgent : undefined;
  const epic =
    typeof record.epic === "string" && record.epic.trim() !== ""
      ? record.epic.trim()
      : undefined;
  const at =
    typeof record.at === "string" &&
    record.at.trim().toLowerCase() === "boundary"
      ? ("boundary" as const)
      : undefined;
  if (urgent === undefined && epic === undefined && at === undefined) {
    return { urgent: false, text: raw };
  }
  return {
    urgent: urgent ?? false,
    ...(at ? { at } : {}),
    ...(epic ? { epic } : {}),
    text: match[2] ?? "",
  };
}

const BOUNDARY_WAIT_PHRASES = [
  /\b(?:wait|hold|defer|leave|save)\s+(?:this\s+|it\s+)?(?:for|until|till|to)\s+(?:the\s+)?(?:next\s+)?(?:architect\s+)?(?:boundary|consult)\b/i,
  /\b(?:until|till)\s+(?:the\s+)?(?:next\s+)?(?:architect\s+)?(?:boundary|consult)\b/i,
  /\bat\s+(?:the\s+)?next\s+(?:architect\s+)?(?:boundary|consult)\b/i,
  /\b(?:evaluate|assess|revisit|consider|address|handle|triage|decide|review)\s+(?:this\s+|it\s+)?at\s+(?:the\s+)?(?:next\s+)?(?:architect\s+)?boundary\b/i,
];

/**
 * True when a steer asks to wait for the next consult, either via `at:
 * boundary` frontmatter or explicitly in its words. Held unprocessed in the
 * inbox until the next consult.
 */
export function isBoundarySteer(steer: Pick<Steer, "at" | "text">): boolean {
  if (steer.at === "boundary") return true;
  return BOUNDARY_WAIT_PHRASES.some((pattern) => pattern.test(steer.text));
}

function hashSuffix(hash: string): string {
  return hash.slice(0, 8);
}

export function archiveName(file: string, hash: string): string {
  const ext = path.extname(file);
  const stem = path.basename(file, ext);
  return `${stem}.${hashSuffix(hash)}${ext}`;
}

/**
 * File names already spent. Identity is the file name, not its text: dropping
 * the same text under a new name is a second steer that must be answered.
 */
async function processedNames(store: ArtifactStore): Promise<Set<string>> {
  return new Set(await store.mailbox.files("processed"));
}

/**
 * Files appearing directly in the inbox may belong to a naive writer that is
 * still writing. Nothing on the filesystem marks a write finished, so a size
 * that holds across one settle interval is the reader-side contract. Correct
 * writers (`postSteer`) use tmp + rename and pass at once.
 */
async function stableInboxNames(
  store: ArtifactStore,
  settleMs: number,
): Promise<string[]> {
  const first = await store.mailbox.sizes("inbox");
  if (first.size === 0 || settleMs <= 0) return [...first.keys()];
  await sleep(settleMs);
  const second = await store.mailbox.sizes("inbox");
  return [...first.entries()]
    .filter(([name, size]) => second.get(name) === size)
    .map(([name]) => name);
}

/** Inbox files are user drops; a file still growing is left for the next boundary. */
export async function scanInbox(
  store: ArtifactStore,
  opts: ScanOptions = {},
): Promise<Steer[]> {
  const names = await stableInboxNames(
    store,
    opts.settleMs ?? DEFAULT_SETTLE_MS,
  );
  if (names.length === 0) return [];
  const seen = await processedNames(store);
  const steers: Steer[] = [];
  for (const file of names) {
    const text = await store.mailbox.read("inbox", file);
    if (text === null) continue;
    const hash = contentHash(text);
    const parsed = parseSteerText(text);
    const steer: Steer = {
      id: path.basename(file, path.extname(file)),
      file,
      relPath: store.mailbox.rel("inbox", file),
      text: parsed.text,
      hash,
      urgent: parsed.urgent,
      ...(parsed.at ? { at: parsed.at } : {}),
      ...(parsed.epic ? { epic: parsed.epic } : {}),
    };
    if (seen.has(file)) {
      // The same file name was already processed: a replay, not a new steer.
      await archiveDuplicate(store, steer);
      continue;
    }
    steers.push(steer);
  }
  return steers;
}

/**
 * Writes a steer into the inbox the way every writer must: a private file on
 * the same filesystem, then rename. Readers never see a partial file.
 */
export async function postSteer(
  store: ArtifactStore,
  id: string,
  text: string,
): Promise<string> {
  if (!/^[a-z0-9][a-z0-9._-]*$/i.test(id)) {
    throw new Error(`steer id "${id}" must be a safe file name`);
  }
  if (id.startsWith(SEPARATE_HOLD_PREFIX)) {
    throw new Error(
      `steer id "${id}" starts with "${SEPARATE_HOLD_PREFIX}", a prefix reserved to the kernel's separate holds`,
    );
  }
  const content = `${text.trim()}\n`;
  const hash = contentHash(content);
  let name = `${id}.md`;
  const existing = await store.mailbox.read("inbox", name);
  if (existing !== null) {
    if (contentHash(existing) === hash) {
      return store.mailbox.rel("inbox", name);
    }
    name = archiveName(name, hash);
  }
  await store.mailbox.publish(name, content);
  return store.mailbox.rel("inbox", name);
}

async function archiveDuplicate(
  store: ArtifactStore,
  steer: Steer,
): Promise<void> {
  await store.mailbox.move(
    "inbox",
    steer.file,
    "processed",
    archiveName(steer.file, steer.hash),
  );
}

/**
 * Moves a claimed steer to processed. Replaying a crash that already moved it
 * is a no-op; a name collision from a different content keeps both files.
 */
export async function markProcessed(
  store: ArtifactStore,
  steer: Steer,
): Promise<void> {
  const existing = await store.mailbox.read("processed", steer.file);
  if (existing !== null && contentHash(existing) === steer.hash) {
    await store.mailbox.remove("inbox", steer.file);
    return;
  }
  const target =
    existing === null ? steer.file : archiveName(steer.file, steer.hash);
  await store.mailbox.move("inbox", steer.file, "processed", target);
}
