/**
 * The turn context map: prepared inputs leave the wire, the instruction
 * carries a pointer instead.
 *
 * One mechanism in the shared renderer (`prepareTurn`): after a template
 * renders through its overlay layers exactly as before, the complete rendered
 * ask is published in a map file beside the outcome and the agent receives
 * one short instruction rendered from the overlayable `turn-map-instruction`
 * template plus the map path. The map itself is rendered from the overlayable
 * `turn-map` template: assignment, bounds and delivery entry points first,
 * then the complete rendered ask and every prepared input as sections
 * referenced by §name. Evidence variables over the threshold or of evidence
 * kind are published as §name references in the map when their exact value
 * appears, and none of the rendered ask's prepared material reaches the wire
 * even below `TURN_MAP_MIN_BYTES`.
 *
 * Every ask — small, transformed or oversized, initial, resumed, repair,
 * hosted consult — passes through this one path; no per-role escape. The
 * shared renderer already selected the initial/resumed template and its
 * overlays, and the instruction and map templates are overlayable through the
 * same prompt layers.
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
import { builtinPrompts, type PromptLibrary, shellQuote } from "../prompts.js";
import type { MappedAsk, TurnMapFacts, TurnMapSection } from "./types.js";

/** Non-evidence variables over this many UTF-8 bytes ride in the map, not inline. */
export const TURN_MAP_MIN_BYTES = 512;

/** The whole dispatched instruction, map pointer included, never exceeds this many UTF-8 bytes. */
export const TURN_MAP_MAX_PROMPT_BYTES = 2048;

/** The overlayable instruction and map templates rendered through the prompt library. */
const INSTRUCTION_TEMPLATE = "turn-map-instruction";
const MAP_TEMPLATE = "turn-map";

/** Assignment pointers the instruction and map name again, by template label. */
const ASSIGNMENT_KEYS = [
  "task_path",
  "front_pack",
  "pack_path",
  "plan_path",
  "intent_path",
  "plans",
  "tasks_dir",
] as const;

/**
 * Entry points tried on the bounded instruction while they fit: assignment
 * first, then bounds, then the section index. The map always carries all of
 * them, so a dropped line stays one pointer away.
 */
const FIT_KEYS = [
  ...ASSIGNMENT_KEYS,
  "context_map_cwd",
  "context_map_step",
  "context_map_section_names",
] as const;

/**
 * Variables that are prepared evidence by kind, whatever their size: the
 * filled outcome example, diffs, concerns, findings and gate records ride in
 * the map as sections even when smaller than `TURN_MAP_MIN_BYTES`.
 */
const ALWAYS_OFF_WIRE = new Set([
  "base_gates",
  "checks_result",
  "concerns",
  "conflicts",
  "current_infra",
  "dep_findings",
  "digest",
  "env_notes",
  "existing_tasks",
  "findings",
  "fix_dispositions",
  "gate_results",
  "incident_evidence",
  "milestone_limits",
  "open_concerns",
  "outcome_schema",
  "plan_checks",
  "plan_diff",
  "plan_notes",
  "prior_concerns",
  "prior_findings",
  "repair",
  "stalls",
  "steer",
  "steers",
  "steers_index",
  "task_frontmatter",
  "technical_findings",
]);

/** Sentinel values that mean "nothing prepared" and must stay inline. */
const PLACEHOLDER_VALUES = new Set([
  "none",
  "none recorded",
  "not recorded",
  "no checks run",
  "no slow gate ran",
  "pass",
  "true",
  "false",
  "unknown",
]);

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
 * threshold, or prepared evidence by kind, whose exact value the render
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
    if (!prompt.includes(value)) continue;
    if (ALWAYS_OFF_WIRE.has(name)) {
      if (PLACEHOLDER_VALUES.has(value.trim().toLowerCase())) continue;
    } else if (utf8Length(value) <= TURN_MAP_MIN_BYTES) {
      continue;
    }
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

/** Replaces one prepared value with its section reference, keeping short values word-bounded. */
function replaceSectionValue(
  text: string,
  value: string,
  reference: string,
): string {
  if (value === "" || !text.includes(value)) return text;
  if (utf8Length(value) >= 12) return text.split(value).join(reference);
  const escaped = value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const before = /^[A-Za-z0-9_]/.test(value) ? "(?<![A-Za-z0-9_])" : "";
  const after = /[A-Za-z0-9_]$/.test(value) ? "(?![A-Za-z0-9_])" : "";
  return text.replace(
    new RegExp(`${before}${escaped}${after}`, "g"),
    () => reference,
  );
}

/**
 * The sections index and bodies inserted into the map template. `headerLine`
 * is the 0-based line of the `## Sections` heading in the rendered map, so
 * each index entry carries the body's exact 1-based inclusive line range;
 * `applyTurnMap` learns it from a first render, then re-renders.
 */
function renderSections(
  sections: readonly TurnMapSection[],
  headerLine: number,
): string {
  const indexLines: string[] = [];
  // 1-based first body line: heading, blank, one index line per section,
  // then blank, heading and blank before the first value.
  let cursor = headerLine + sections.length + 6;
  for (const section of sections) {
    const start = cursor;
    const end = start + valueLineCount(section.value) - 1;
    cursor = end + 4;
    indexLines.push(
      `- §${section.name} — lines ${start}-${end} (1-based inclusive), ${utf8Length(section.value)} bytes`,
    );
  }
  const lines = ["## Sections", "", ...indexLines];
  for (const section of sections) {
    lines.push("", `## ${section.name}`, "", section.value);
  }
  return lines.join("\n");
}

/**
 * Finds the 0-based line of the sections block heading, or -1. A prepared value before
 * the block may contain its own `## Sections` line, so the real block is the one carrying
 * this map's first index line, with its exact byte length.
 */
function sectionsHeaderLine(
  content: string,
  sections: readonly TurnMapSection[],
): number {
  const first = sections[0];
  if (!first) return -1;
  const firstBytes = utf8Length(first.value);
  const lines = content.split("\n");
  for (let i = 0; i + 2 < lines.length; i++) {
    const indexLine = lines[i + 2];
    if (lines[i] !== "## Sections" || lines[i + 1] !== "" || !indexLine)
      continue;
    const match =
      /^- §(.+) — lines (\d+)-(\d+) \(1-based inclusive\), (\d+) bytes$/.exec(
        indexLine,
      );
    if (match && match[1] === first.name && Number(match[4]) === firstBytes) {
      return i;
    }
  }
  return -1;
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
    let held = "";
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

function validateCommandOf(
  facts: TurnMapFacts,
  values: Readonly<Record<string, unknown>>,
): string {
  const fromValues = values.validate_cmd;
  if (typeof fromValues === "string" && fromValues !== "") {
    return fromValues;
  }
  return typeof facts.validateCmd === "string" && facts.validateCmd !== ""
    ? facts.validateCmd
    : "";
}

/**
 * The variables both templates render with: the turn's values, the facts
 * the map always names, and empty defaults for assignment pointers a role
 * does not use so the templates never hit a missing variable.
 */
function templateVars(
  values: Readonly<Record<string, unknown>>,
  facts: TurnMapFacts,
  validateInvocation: string,
  extras: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const vars: Record<string, unknown> = {
    ...values,
    outcome_path: facts.outcomePath,
    validate_invocation: validateInvocation,
    context_map_step: facts.step,
    context_map_prompt: facts.promptName,
    context_map_cwd: facts.cwd,
    ...extras,
  };
  for (const key of ASSIGNMENT_KEYS) {
    if (typeof vars[key] !== "string") vars[key] = "";
  }
  return vars;
}

/**
 * Renders the bounded instruction from its overlayable template, adding
 * entry points one at a time while they fit. The core lines (map pointer,
 * complete ask pointer, outcome and applicable validation) must themselves
 * fit; refusing loudly beats sending an over-bound or clipped instruction.
 */
function renderInstruction(
  library: PromptLibrary,
  mapPath: string,
  fullVars: Record<string, unknown>,
): string {
  const renderVars: Record<string, unknown> = { ...fullVars };
  for (const key of FIT_KEYS) renderVars[key] = "";
  const render = (): string => library.render(INSTRUCTION_TEMPLATE, renderVars);
  let current = render();
  if (utf8Length(current) > TURN_MAP_MAX_PROMPT_BYTES) {
    throw new Error(
      `turn context map instruction exceeds ${TURN_MAP_MAX_PROMPT_BYTES} bytes ` +
        `for map at ${mapPath}; refusing to send the ask inline or clipped`,
    );
  }
  for (const key of FIT_KEYS) {
    const value = fullVars[key];
    if (typeof value !== "string" || value === "") continue;
    renderVars[key] = value;
    const candidate = render();
    if (utf8Length(candidate) <= TURN_MAP_MAX_PROMPT_BYTES) current = candidate;
    else renderVars[key] = "";
  }
  return current;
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
 * The instruction for one ask: the rendered ask is published in a map beside
 * the outcome, with each prepared input replaced by its §name reference, and
 * the wire carries the overlayable short instruction pointing at the map.
 * `registerMap`, when given, learns the published path so the turn can retire
 * its maps together.
 */
export function applyTurnMap(
  prompt: string,
  values: Readonly<Record<string, unknown>>,
  facts: TurnMapFacts,
  registerMap?: (mapPath: string) => void,
  library: PromptLibrary = builtinPrompts(),
): MappedAsk {
  const sections = turnMapSections(prompt, values);
  const longestFirst = [...sections].sort(
    (a, b) =>
      utf8Length(b.value) - utf8Length(a.value) || a.name.localeCompare(b.name),
  );
  const instructionName = instructionSectionName(sections);
  let instructionValue = prompt;
  for (const section of longestFirst) {
    const occursOnce = prompt.split(section.value).length - 1 === 1;
    if (utf8Length(section.value) > TURN_MAP_MIN_BYTES || occursOnce) {
      instructionValue = replaceSectionValue(
        instructionValue,
        section.value,
        `§${section.name}`,
      );
    }
  }
  const mapSections: TurnMapSection[] = [
    { name: instructionName, value: instructionValue },
    ...sections,
  ];
  const validateCmd = validateCommandOf(facts, values);
  const validateInvocation =
    validateCmd === "" ? "" : `${validateCmd} ${shellQuote(facts.outcomePath)}`;
  const sharedExtras = {
    context_map_instruction_section: instructionName,
    context_map_section_names: mapSections
      .map((section) => `§${section.name}`)
      .join(", "),
  };
  const renderContent = (sectionsText: string): string =>
    library.render(
      MAP_TEMPLATE,
      templateVars(values, facts, validateInvocation, {
        ...sharedExtras,
        context_map_sections: sectionsText,
      }),
    );
  // The index ranges depend on where the template places the sections
  // block, which only the rendered map knows; the block's line count is
  // range-independent, so a second render with the learned offset is exact.
  // `sectionsHeaderLine` validates the candidate heading against the first
  // index line, since a prepared value rendered before the block may itself
  // contain a `## Sections` line.
  let sectionsText = renderSections(mapSections, 0);
  let content = renderContent(sectionsText);
  const headerLine = sectionsHeaderLine(content, mapSections);
  if (headerLine > 0) {
    sectionsText = renderSections(mapSections, headerLine);
    content = renderContent(sectionsText);
  }
  const mapPath = mapPathFor(facts.outcomePath, content);
  const instruction = renderInstruction(
    library,
    mapPath,
    templateVars(values, facts, validateInvocation, {
      ...sharedExtras,
      context_map_sections: sectionsText,
      context_map_path: mapPath,
    }),
  );
  const publishedPath = publishTurnMap(facts.outcomePath, content);
  registerMap?.(publishedPath);
  return {
    prompt: instruction,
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
  library: PromptLibrary = builtinPrompts(),
): MappedAsk {
  const command = validateCommandOf(facts, values);
  const nextFacts: TurnMapFacts = { ...facts };
  if (command !== "") nextFacts.validateCmd = command;
  else delete nextFacts.validateCmd;
  return applyTurnMap(prompt, values, nextFacts, register, library);
}
