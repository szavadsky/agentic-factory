/**
 * The plugin manifest check: the shipped `.claude-plugin/plugin.json` matches
 * the Claude Code shape lint accepts, and every skill directory it names holds
 * a SKILL.md. The manifest only points at the skills; the operator flow lives
 * in their text, so a harness that reads SKILL.md alone still runs it.
 */

import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { walkFiles } from "../src/core/files.js";

/** The manifest path relative to the plugin root; tests use it instead of restating the fixed name. */
export const MANIFEST = ".claude-plugin/plugin.json";

const pluginPath = z.string().regex(/^\.\/.*/);
const kebab = z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
const semver = z.string().regex(/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/);
const short = z.string().min(1);

/**
 * The `.claude-plugin/plugin.json` lint accepts: metadata and the skill
 * pointer only; a manifest-only part (commands, hooks, MCP wiring) stays
 * rejected until the intent allows it.
 */
const manifestSchema = z.strictObject({
  $schema: z.string().optional(),
  name: kebab,
  version: semver.optional(),
  description: short.optional(),
  author: z
    .strictObject({
      name: short.optional(),
      email: z.string().optional(),
      url: z.string().optional(),
    })
    .optional(),
  homepage: z.string().optional(),
  repository: z.string().optional(),
  license: short.optional(),
  keywords: z.array(short).optional(),
  skills: z.union([pluginPath, z.array(pluginPath).min(1)]).optional(),
});

type Issue = z.ZodError["issues"][number];

interface ParsedManifest {
  value?: unknown;
  problem?: string;
}

interface SkillsManifest {
  skills?: string | string[];
}

/** One check finding, prefixed with the manifest it is about. */
function problem(text: string): string {
  return `plugin manifest: ${MANIFEST}: ${text}`;
}

function readManifest(root: string): ParsedManifest {
  const file = path.join(root, MANIFEST);
  if (!fs.existsSync(file)) return { problem: "missing" };
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (error) {
    return { problem: `unreadable (${(error as Error).message})` };
  }
  try {
    return { value: JSON.parse(text) };
  } catch (error) {
    return { problem: `not JSON (${(error as Error).message})` };
  }
}

/** One zod issue in the ajv wording callers and tests already match on. */
function schemaProblem(issue: Issue): string {
  const at = issue.path.length === 0 ? "/" : `/${issue.path.join("/")}`;
  // zod reports a missing required key as `received undefined`; the parsed
  // manifest never carries an explicit undefined, so this cannot misfire.
  const missing =
    issue.path.length > 0 && issue.message.endsWith("received undefined");
  let message: string;
  switch (issue.code) {
    case "invalid_type":
      message = missing
        ? `must have required property '${String(issue.path.at(-1))}'`
        : `must be ${issue.expected}`;
      break;
    case "unrecognized_keys":
      message = "must NOT have additional properties";
      break;
    case "invalid_format":
      // zod renders a pattern as `/…/`; ajv quoted the bare pattern.
      message =
        issue.format === "regex" && issue.pattern !== undefined
          ? `must match pattern "${issue.pattern.slice(1, -1)}"`
          : issue.message;
      break;
    case "too_small":
      message =
        issue.origin === "array"
          ? `must NOT have fewer than ${issue.minimum} items`
          : `must NOT have fewer than ${issue.minimum} characters`;
      break;
    case "invalid_union":
      message = "must match a schema in anyOf";
      break;
    default:
      message = issue.message;
  }
  return problem(`${at} ${message}`);
}

/**
 * Every problem for one issue. A union failure expands to the branch errors
 * ajv emitted, then the anyOf error itself.
 */
function schemaProblems(issue: Issue): string[] {
  if (issue.code !== "invalid_union") return [schemaProblem(issue)];
  const at = issue.path.length === 0 ? "/" : `/${issue.path.join("/")}`;
  // Branch issues carry paths relative to the union entry.
  const branches = issue.errors.flatMap((branch) =>
    branch.map((sub) =>
      schemaProblem({
        ...sub,
        path: [...issue.path, ...sub.path],
      } as Issue),
    ),
  );
  return [...branches, problem(`${at} must match a schema in anyOf`)];
}

/** The declared skill paths, string or array, as the schema allows. */
function declaredSkills(manifest: unknown): string[] {
  const { skills } = manifest as SkillsManifest;
  if (skills === undefined) return [];
  return typeof skills === "string" ? [skills] : skills;
}

function skillPathProblems(root: string, rel: string): string[] {
  const full = path.resolve(root, rel);
  const inside = path.relative(root, full);
  if (inside.startsWith("..") || path.isAbsolute(inside)) {
    return [problem(`skills path "${rel}" escapes the plugin root`)];
  }
  const stats = fs.statSync(full, { throwIfNoEntry: false });
  if (!stats?.isDirectory()) {
    return [problem(`skills path "${rel}" is not a directory`)];
  }
  const skills = walkFiles(full, (file) => path.basename(file) === "SKILL.md");
  return skills.length > 0
    ? []
    : [problem(`skills path "${rel}" holds no SKILL.md`)];
}

/** Every problem with the plugin manifest, or an empty list when it is sound. */
export function pluginManifestProblems(root: string): string[] {
  const parsed = readManifest(root);
  if (parsed.problem !== undefined) return [problem(parsed.problem)];
  const result = manifestSchema.safeParse(parsed.value);
  if (!result.success) return result.error.issues.flatMap(schemaProblems);
  return declaredSkills(result.data).flatMap((rel) =>
    skillPathProblems(root, rel),
  );
}
