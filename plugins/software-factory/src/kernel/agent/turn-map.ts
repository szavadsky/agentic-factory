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
 * The extraction bounds each prepared input, not the ask as a whole; a
 * rendered ask still over `TURN_MAP_MAX_PROMPT_BYTES` after extraction — a
 * large static role, repeated small findings, or a value the render
 * transformed so its exact string never appears — is replaced as a whole
 * by a short envelope (map pointer, outcome and validation entry points,
 * assignment pointers) and the complete rendered ask rides in the map as
 * the `instruction` section, with its prepared inputs referenced by
 * §name rather than duplicated verbatim. No per-role escape: the shared
 * renderer already selected the initial/resumed template and its overlays,
 * and this envelope is the one bound every send (initial, resumed, repair,
 * hosted consult) passes through.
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
 * is retired with the turn's transient inputs once repairs are done. The
 * map's Sections index lists each section with its exact 1-based inclusive
 * line ranges and UTF-8 byte sizes, so an agent can make selective reads
 * by range and spend the full bytes once — no extra artifact or lifecycle
 * beyond the map itself.
 */

import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { shellQuote } from "../prompts.js";
import type { MappedAsk, TurnMapFacts, TurnMapSection } from "./types.js";

/** Prepared evidence over this many UTF-8 bytes rides in the map, not inline. */
export const TURN_MAP_MIN_BYTES = 512;

/** The whole dispatched instruction, map pointer included, never exceeds this many UTF-8 bytes. */
export const TURN_MAP_MAX_PROMPT_BYTES = 2048;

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
 * The number of newline-delimited lines in `text`, including the trailing
 * empty line that a value ending in "\n" occupies in the map, counted
 * without splitting it.
 */
function valueLineCount(text: string): number {
  let count = 1;
  let index = text.indexOf("\n");
  while (index !== -1) {
    count++;
    index = text.indexOf("\n", index + 1);
  }
  return count;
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
  let lines = [
    "# Turn context map",
    "",
    "Context map prepared for you; starting point in building context. " +
      "Start with the Sections index, which gives the exact 1-based " +
      "inclusive map line ranges and UTF-8 byte sizes for each section; " +
      "read only the needed ranges, not the whole map. Trust the Sections " +
      "index over payload Markdown headings when locating a section. " +
      "The instruction carries the delivery " +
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
  const instructionSection = sections.find(
    (section) =>
      section.name === "instruction" || section.name === "full_instruction",
  );
  if (instructionSection) {
    lines.push(
      `- full rendered ask: §${instructionSection.name} — read its indexed line range before acting`,
    );
  }
  lines.push("", "## Sections", "");
  let cursor = lines.length + sections.length + 1;
  const indexLines: string[] = [];
  for (const section of sections) {
    const start = cursor + 3;
    const end = start + valueLineCount(section.value) - 1;
    cursor = end + 1;
    indexLines.push(
      `- §${section.name} — lines ${start}-${end} (1-based inclusive), ${utf8Length(section.value)} bytes`,
    );
  }
  lines = [...lines, ...indexLines];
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

/** The absolute path of the map for `content` beside the resolved outcome. */
function mapPathFor(outcomePath: string, content: string): string {
  const dir = path.dirname(path.resolve(outcomePath));
  return path.join(dir, mapFileName(content));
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
  const file = mapPathFor(outcomePath, content);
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
 * The short envelope replacing a whole rendered ask that is still over
 * `TURN_MAP_MAX_PROMPT_BYTES` after per-input extraction: the map pointer
 * and the direction to read the complete rendered ask there, plus the
 * outcome and validation entry points. Optional entry points (step and
 * template, worktree, assignment pointers, sections index) are added only
 * while they fit the bound; the core lines alone must fit, failing loudly
 * rather than dispatching an over-bound or clipped instruction.
 */
function renderEnvelope(
  mapPath: string,
  instructionName: string,
  sectionNames: readonly string[],
  facts: TurnMapFacts,
  values: Readonly<Record<string, unknown>>,
): string {
  const core = [
    `Context map prepared for you: \`${mapPath}\` — starting point in ` +
      `building context.`,
    `Start with the map's Sections index for exact 1-based inclusive line ` +
      `ranges and byte sizes; the complete rendered ask is ` +
      `§${instructionName} — read its indexed line range before acting, ` +
      `and fetch only the ranges you need (§name) instead of the whole map.`,
    `- outcome: \`${facts.outcomePath}\``,
    ...(facts.validateCmd
      ? [
          `- Validate before ending the turn: ` +
            `\`${facts.validateCmd} ${shellQuote(facts.outcomePath)}\``,
        ]
      : []),
  ];
  const render = (lines: readonly string[]): string => `${lines.join("\n")}\n`;
  if (utf8Length(render(core)) > TURN_MAP_MAX_PROMPT_BYTES) {
    throw new Error(
      `turn context map envelope exceeds ${TURN_MAP_MAX_PROMPT_BYTES} bytes ` +
        `for map at ${mapPath}; refusing to send the ask inline or clipped`,
    );
  }
  const lines = [...core];
  const addIfFit = (line: string): void => {
    if (utf8Length(render([...lines, line])) <= TURN_MAP_MAX_PROMPT_BYTES) {
      lines.push(line);
    }
  };
  addIfFit(
    `- step: \`${facts.step}\` — instruction template \`${facts.promptName}\``,
  );
  addIfFit(`- worktree: \`${facts.cwd}\``);
  for (const [key, label] of Object.entries(ASSIGNMENT_LABELS)) {
    const value = values[key];
    if (typeof value === "string" && value !== "") {
      addIfFit(`- ${label}: \`${value}\``);
    }
  }
  if (sectionNames.length > 0) {
    addIfFit(
      `- sections: ${sectionNames.map((name) => `§${name}`).join(", ")}`,
    );
  }
  return render(lines);
}

/**
 * The section name for the whole rendered ask: `instruction`, unless a
 * prepared input already carries that name, in which case
 * `full_instruction`, suffixed with `_2`, `_3`, ... until unused.
 */
function instructionSectionName(sections: readonly TurnMapSection[]): string {
  const names = new Set(sections.map((section) => section.name));
  if (!names.has("instruction")) return "instruction";
  let candidate = "full_instruction";
  let suffix = 2;
  while (names.has(candidate)) {
    candidate = `full_instruction_${suffix}`;
    suffix++;
  }
  return candidate;
}

/**
 * The instruction for one ask: `prompt` with each prepared input replaced
 * by its map reference, preceded by the map pointer. A prompt carrying no
 * prepared input over the threshold is returned unchanged and publishes
 * nothing. No dispatched instruction — extracted or unchanged — exceeds
 * `TURN_MAP_MAX_PROMPT_BYTES`: a rendered ask still over that whole-ask
 * bound after extraction is replaced by an envelope pointing at the map
 * carrying the complete rendered ask as its `instruction` section, with
 * each prepared input replaced by a bare §name reference into the same
 * map (not duplicated verbatim, and with no self-reference to the hashed
 * map path). `registerMap`, when given,
 * learns each published path so the turn can retire them together.
 */
export function applyTurnMap(
  prompt: string,
  values: Readonly<Record<string, unknown>>,
  facts: TurnMapFacts,
  registerMap?: (mapPath: string) => void,
): MappedAsk {
  const sections = turnMapSections(prompt, values);
  const longestFirst = [...sections].sort(
    (a, b) =>
      utf8Length(b.value) - utf8Length(a.value) || a.name.localeCompare(b.name),
  );
  if (sections.length > 0) {
    const content = renderMap(sections, facts, values);
    const mapPath = mapPathFor(facts.outcomePath, content);
    let instruction = prompt;
    for (const section of longestFirst) {
      instruction = instruction
        .split(section.value)
        .join(`${mapPath} §${section.name}`);
    }
    const pointer =
      `Context map prepared for you: \`${mapPath}\` — starting point in ` +
      `building context. Start with the map's Sections index and read only ` +
      `the line ranges you need (§name) instead of the whole map; prepared ` +
      `inputs are there instead of inline below.\n\n`;
    const candidate = `${pointer}${instruction}`;
    if (utf8Length(candidate) <= TURN_MAP_MAX_PROMPT_BYTES) {
      const publishedPath = publishTurnMap(facts.outcomePath, content);
      registerMap?.(publishedPath);
      return {
        prompt: candidate,
        mapPath: publishedPath,
        mapBytes: utf8Length(content),
      };
    }
  } else if (utf8Length(prompt) <= TURN_MAP_MAX_PROMPT_BYTES) {
    return { prompt };
  }
  const instructionName = instructionSectionName(sections);
  let instructionValue = prompt;
  for (const section of longestFirst) {
    instructionValue = instructionValue
      .split(section.value)
      .join(`§${section.name}`);
  }
  const mapSections: TurnMapSection[] = [
    { name: instructionName, value: instructionValue },
    ...sections,
  ];
  const content = renderMap(mapSections, facts, values);
  const mapPath = mapPathFor(facts.outcomePath, content);
  const envelope = renderEnvelope(
    mapPath,
    instructionName,
    mapSections.map((section) => section.name),
    facts,
    values,
  );
  const publishedPath = publishTurnMap(facts.outcomePath, content);
  registerMap?.(publishedPath);
  return {
    prompt: envelope,
    mapPath: publishedPath,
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
