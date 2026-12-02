/**
 * Parsing, validating, formatting and appending fenced `rotation` YAML blocks
 * in the operator rotation journal (e.g. `bootstrap/LOG.md`).
 */

import fs from "node:fs";
import path from "node:path";
import yaml from "yaml";
import type { RotationJournalTail } from "./rotation-types.js";

const ROTATION_BLOCK = /^```rotation[^\S\n]*\n([\s\S]*?)^```[^\S\n]*$/gm;

/**
 * The last rotation entry's `launch` and `changed`, or undefined when the
 * journal holds no rotation block yet. A missing file or a block that does not
 * say what it changed is an error, never an empty history.
 */
export function readLastRotationEntry(
  journalPath: string,
): RotationJournalTail | undefined {
  const resolved = path.resolve(journalPath);
  if (!fs.existsSync(resolved)) {
    throw new Error(`rotation journal not found: ${journalPath}`);
  }
  const text = fs.readFileSync(resolved, "utf8");
  const blocks = [...text.matchAll(ROTATION_BLOCK)];
  const last = blocks[blocks.length - 1];
  if (!last) return undefined;
  let entry: unknown;
  try {
    entry = yaml.parse(last[1] ?? "");
  } catch (err) {
    throw new Error(
      `${resolved}: last rotation entry is invalid YAML: ${(err as Error).message.split("\n")[0]}`,
    );
  }
  if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
    throw new Error(`${resolved}: last rotation entry is not a mapping`);
  }
  const { launch, changed } = entry as Record<string, unknown>;
  if (changed !== null && typeof changed !== "string") {
    throw new Error(
      `${resolved}: last rotation entry needs "changed" as a dimension id or null`,
    );
  }
  return {
    ...(typeof launch === "string" ? { launch } : {}),
    changed,
  };
}

import { z } from "zod";
import { issueText } from "./findings.js";
import type { RotationEntry, RotationYardsticks } from "./rotation-types.js";

const ROTATION_FENCE_START = /^```rotation\s*$/;
const FENCE_END = /^```\s*$/;

export const rotationYardsticksSchema: z.ZodType<RotationYardsticks> = z
  .object({
    mergedTasks: z.number().int().nonnegative(),
    relCostPerMerged: z.number().nonnegative().nullable(),
    tokensPerMerged: z.number().nonnegative().nullable(),
    wallSecPerMerged: z.number().nonnegative().nullable(),
    wastedTurnShare: z.number().min(0).max(1),
  })
  .strict();

export const rotationEntrySchema: z.ZodType<RotationEntry> = z
  .object({
    launch: z.string().min(1),
    runConfig: z.string().min(1),
    repo: z.string().min(1),
    changed: z.string().min(1).nullable(),
    values: z.record(z.string().min(1), z.string().min(1)),
    yardsticks: rotationYardsticksSchema,
  })
  .strict();

/** Extracts and validates every fenced `rotation` YAML block in a markdown journal. */
export function parseRotationEntries(
  markdown: string,
  sourceLabel = "journal",
): RotationEntry[] {
  const lines = markdown.split(/\r?\n/);
  const entries: RotationEntry[] = [];
  let inBlock = false;
  let buffer: string[] = [];

  for (const line of lines) {
    if (!inBlock) {
      if (ROTATION_FENCE_START.test(line)) {
        inBlock = true;
        buffer = [];
      }
      continue;
    }
    if (FENCE_END.test(line)) {
      inBlock = false;
      const index = entries.length + 1;
      const body = buffer.join("\n");
      let raw: unknown;
      try {
        raw = yaml.parse(body);
      } catch (err) {
        throw new Error(
          `${sourceLabel}: invalid YAML in rotation entry #${index}: ${(err as Error).message.split("\n")[0]}`,
        );
      }
      const parsed = rotationEntrySchema.safeParse(raw ?? {});
      if (!parsed.success) {
        const issues = parsed.error.issues
          .map((issue) => issueText(issue))
          .join("; ");
        throw new Error(
          `${sourceLabel}: invalid rotation entry #${index}: ${issues}`,
        );
      }
      entries.push(parsed.data);
      continue;
    }
    buffer.push(line);
  }

  if (inBlock) {
    throw new Error(`${sourceLabel}: unclosed rotation block`);
  }
  return entries;
}

/** Reads all `RotationEntry` blocks from `journalPath`; returns `[]` when the file does not exist yet. */
export function readRotationJournal(journalPath: string): RotationEntry[] {
  const resolved = path.resolve(journalPath);
  const stat = fs.statSync(resolved, { throwIfNoEntry: false });
  if (!stat) return [];
  if (!stat.isFile()) {
    throw new Error(`rotation journal is not a file: ${journalPath}`);
  }
  const text = fs.readFileSync(resolved, "utf8");
  return parseRotationEntries(text, resolved);
}

/** Returns the last `RotationEntry` in `journalPath`, or `undefined` when none exist. */
export function lastRotationEntry(
  journalPath: string,
): RotationEntry | undefined {
  return readRotationJournal(journalPath).at(-1);
}

/** Formats one `RotationEntry` as a fenced `rotation` YAML block. */
export function formatRotationEntry(entry: RotationEntry): string {
  const body = yaml.stringify(entry).trimEnd();
  return ["```rotation", body, "```"].join("\n");
}

/** Appends one fenced `rotation` YAML block to `journalPath`, creating parent dirs if needed. */
export function appendRotationEntry(
  journalPath: string,
  entry: RotationEntry,
): void {
  const resolved = path.resolve(journalPath);
  const stat = fs.statSync(resolved, { throwIfNoEntry: false });
  if (stat && !stat.isFile()) {
    throw new Error(`rotation journal is not a file: ${journalPath}`);
  }
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  const existing = stat ? fs.readFileSync(resolved, "utf8") : "";
  const separator =
    existing.length === 0
      ? ""
      : existing.endsWith("\n\n")
        ? ""
        : existing.endsWith("\n")
          ? "\n"
          : "\n\n";
  const block = `${formatRotationEntry(entry)}\n`;
  fs.appendFileSync(resolved, `${separator}${block}`, "utf8");
}
