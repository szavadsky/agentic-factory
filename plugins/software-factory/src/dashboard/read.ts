/** Small read-only filesystem and value coercion helpers for dashboard views. */

import fs from "node:fs";
import yaml from "yaml";

/** Read a UTF-8 file, returning undefined when it does not exist. */
export function readTextFile(file: string): string | undefined {
  try {
    return fs.readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
}

interface ParsedFile {
  value?: unknown;
  error?: string;
}

/** Parse YAML text without throwing; a parse failure is returned as an error. */
export function parseYamlFile(text: string): ParsedFile {
  try {
    return { value: yaml.parse(text) };
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
}

/** Read and parse a JSON file; absence and malformed text are reported separately. */
export function readJsonFile(file: string): {
  value?: unknown;
  missing?: true;
  error?: string;
} {
  let text: string | undefined;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT")
      return { missing: true };
    return { error: err instanceof Error ? err.message : String(err) };
  }
  try {
    return { value: JSON.parse(text) };
  } catch (err) {
    return {
      error: `invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

/** Read a YAML file; absence is reported as missing and parse failures as errors. */
export function readYamlFile(file: string): {
  value?: unknown;
  missing?: true;
  error?: string;
} {
  const text = readTextFile(file);
  if (text === undefined) return { missing: true };
  const parsed = parseYamlFile(text);
  if (parsed.error !== undefined) return { error: parsed.error };
  return { value: parsed.value };
}

/** Plane-object narrowing used for untrusted parsed YAML/JSON. */
export function asRecordMap(
  value: unknown,
): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

export function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

export function asBoolean(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

export function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is string => typeof entry === "string");
}

/** Immediate directory entries, or an empty list when the directory is absent. */
export function listDir(dir: string): fs.Dirent[] {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
}
