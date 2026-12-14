/**
 * The turn context map: prepared inputs leave the wire, the instruction
 * carries a pointer instead.
 *
 * One mechanism in the shared renderer (`prepareTurn`): after a template
 * renders through its overlay layers exactly as before, every prompt
 * variable whose value is prepared evidence over the threshold — plans,
 * concerns, findings, gate records, diffs' summaries, the schema-derived
 * outcome example — is replaced in the instruction by a reference to its
 * section in a map file published beside the outcome, before any harness
 * call. Small variables (paths, ids, short asks) stay inline, so the
 * assignment, bounds, delivery and validation contracts the templates
 * already render are untouched; template conditionals still evaluated
 * against the real values during the render this extraction follows.
 *
 * The map lives in the outcome directory: that directory is already the
 * one records-area path a sandboxed agent may read and write, so no
 * broader records, sibling or checkout grant is needed. Its name hashes
 * the rendered map, so identical renders within a turn reuse one stable
 * map, distinct asks — including two hosted children whose prepared
 * sections match but whose assignment differs — get distinct maps, and
 * concurrent turns each in its own record directory cannot overwrite one
 * another. Publishing fails loudly: a turn whose map cannot be written
 * never falls back to sending the prepared text inline or clipped. The map
 * is retired with the turn's transient inputs once repairs are done.
 */

import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { shellQuote } from "../prompts.js";
import type { MappedAsk, TurnMapFacts, TurnMapSection } from "./types.js";

/** Prepared evidence over this many UTF-8 bytes rides in the map, not inline. */
export const TURN_MAP_MIN_BYTES = 512;

/**
 * Variables that are evidence by kind, whatever their size: the filled
 * outcome example is derived from the schema for the agent to copy, and
 * copying it off the wire keeps every turn's instruction pointer-scale.
 */
const ALWAYS_OFF_WIRE = new Set(["outcome_schema"]);

/** Assignment pointers the map's entry point names again, by label. */
const ASSIGNMENT_LABELS: Readonly<Record<string, string>> = {
  task_path: "task file",
  front_pack: "front pack",
  pack_path: "context pack",
  plan_path: "plan",
  intent_path: "intent",
  plans: "plans",
  tasks_dir: "tasks dir",
};

function utf8Length(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

/**
 * The sections `prompt` carries inline: string variables over the
 * threshold (or always off-wire by kind) whose exact value the render
 * placed in the prompt. A variable the render transformed or never
 * referenced contributes no section and stays as rendered.
 */
export function turnMapSections(
  prompt: string,
  values: Readonly<Record<string, unknown>>,
): TurnMapSection[] {
  const sections: TurnMapSection[] = [];
  const seen = new Set<string>();
  for (const name of Object.keys(values).sort()) {
    const value = values[name];
    if (typeof value !== "string" || value === "" || seen.has(value)) continue;
    if (!ALWAYS_OFF_WIRE.has(name) && utf8Length(value) <= TURN_MAP_MIN_BYTES) {
      continue;
    }
    if (!prompt.includes(value)) continue;
    seen.add(value);
    sections.push({ name, value });
  }
  return sections;
}

/** The map's file name: a hash of its rendered content, stable per distinct ask. */
function mapFileName(content: string): string {
  const hash = createHash("sha1").update(content).digest("hex").slice(0, 12);
  return `context-map-${hash}.md`;
}

/** The map document: entry points first, then one section per prepared input. */
function renderMap(
  sections: readonly TurnMapSection[],
  facts: TurnMapFacts,
  values: Readonly<Record<string, unknown>>,
): string {
  const lines = [
    "# Turn context map",
    "",
    "Context map prepared for you; starting point in building context. " +
      "Read it incrementally by section (§name) — only the sections you need, " +
      "never the whole pack at once. The instruction carries the delivery " +
      "contract; a follow-up that names no assignment finds it in the entry " +
      "points below. Prepared evidence is below by reference.",
    "",
    `- step: \`${facts.step}\` — instruction template \`${facts.promptName}\``,
    `- worktree: \`${facts.cwd}\``,
    `- outcome: \`${facts.outcomePath}\``,
    ...(facts.validateCmd
      ? [
          `- validate before ending the turn: ` +
            `\`${facts.validateCmd} ${shellQuote(facts.outcomePath)}\``,
        ]
      : []),
  ];
  for (const [key, label] of Object.entries(ASSIGNMENT_LABELS)) {
    const value = values[key];
    if (typeof value === "string" && value !== "") {
      lines.push(`- ${label}: \`${value}\``);
    }
  }
  lines.push("", "## Sections", "");
  for (const section of sections) {
    lines.push(`- §${section.name} (${utf8Length(section.value)} bytes)`);
  }
  for (const section of sections) {
    lines.push("", `## ${section.name}`, "", section.value);
  }
  return `${lines.join("\n")}\n`;
}

function publishError(file: string, error: unknown): Error {
  const detail = error instanceof Error ? error.message : String(error);
  return new Error(
    `turn context map publish failed at ${file}: ${detail} ` +
      `(refusing to send prepared context inline or clipped)`,
    { cause: error },
  );
}

/**
 * Publishes the map beside the outcome and returns its absolute path.
 * An existing file with identical content is the same ask reused; one
 * with different content is never overwritten — that is another ask's
 * map (or a collision), and silently replacing it would corrupt the
 * pointer that ask's instruction already carries.
 */
export function publishTurnMap(outcomePath: string, content: string): string {
  const dir = path.dirname(path.resolve(outcomePath));
  const file = path.join(dir, mapFileName(content));
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch (error) {
    throw publishError(file, error);
  }
  if (fs.existsSync(file)) {
    let held: string;
    try {
      held = fs.readFileSync(file, "utf8");
    } catch (error) {
      throw publishError(file, error);
    }
    if (held === content) return file;
    throw new Error(
      `turn context map collision at ${file}: a different ask's map is ` +
        `already published there; refusing to overwrite it`,
    );
  }
  try {
    fs.writeFileSync(file, content, { encoding: "utf8", flag: "wx" });
  } catch (error) {
    throw publishError(file, error);
  }
  return file;
}

/**
 * The instruction for one ask: `prompt` with each prepared input replaced
 * by its map reference, preceded by the map pointer. A prompt carrying no
 * prepared input over the threshold is returned unchanged and publishes
 * nothing. `registerMap`, when given, learns each published path so the
 * turn can retire them together.
 */
export function applyTurnMap(
  prompt: string,
  values: Readonly<Record<string, unknown>>,
  facts: TurnMapFacts,
  registerMap?: (mapPath: string) => void,
): MappedAsk {
  const sections = turnMapSections(prompt, values);
  if (sections.length === 0) return { prompt };
  const content = renderMap(sections, facts, values);
  const mapPath = publishTurnMap(facts.outcomePath, content);
  registerMap?.(mapPath);
  let instruction = prompt;
  const longestFirst = [...sections].sort(
    (a, b) =>
      utf8Length(b.value) - utf8Length(a.value) || a.name.localeCompare(b.name),
  );
  for (const section of longestFirst) {
    instruction = instruction
      .split(section.value)
      .join(`${mapPath} §${section.name}`);
  }
  const pointer =
    `Context map prepared for you: \`${mapPath}\` — starting point in ` +
    `building context. Prepared inputs are in the map by section (§name); ` +
    `read it incrementally instead of expecting them inline below.\n\n`;
  return {
    prompt: `${pointer}${instruction}`,
    mapPath,
    mapBytes: utf8Length(content),
  };
}

/** Retires a turn's maps once its last reader (the repair loop) is done. */
export function retireTurnMaps(mapPaths: readonly string[]): void {
  for (const mapPath of mapPaths) {
    fs.rmSync(mapPath, { force: true });
  }
}

/**
 * Renders an ask through the turn map, picking `validateCmd` from the prompt
 * variables only when it is a non-empty string, and returning the instruction
 * together with the published map's path and immediate UTF-8 bytes.
 */
export function mappedAskResult(
  prompt: string,
  values: Readonly<Record<string, unknown>>,
  facts: TurnMapFacts,
  register?: (mapPath: string) => void,
): MappedAsk {
  const fromValues = values.validate_cmd;
  const fromFacts = facts.validateCmd;
  const validateCmd =
    typeof fromValues === "string" && fromValues !== ""
      ? fromValues
      : typeof fromFacts === "string" && fromFacts !== ""
        ? fromFacts
        : undefined;
  const nextFacts: TurnMapFacts = { ...facts };
  if (validateCmd !== undefined) {
    nextFacts.validateCmd = validateCmd;
  } else {
    delete nextFacts.validateCmd;
  }
  return applyTurnMap(prompt, values, nextFacts, register);
}
