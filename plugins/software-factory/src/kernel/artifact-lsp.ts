import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { readYaml, writeTextAtomic } from "../core/records/io.js";
import { scriptPath } from "../core/package-root.js";
import { goalSchemasDir } from "./outcome-schemas.js";
import { writeKernelSchemas } from "./schemas.js";
import type { ArtifactLspFiles } from "./artifact-lsp-types.js";

/**
 * The YAML language server omp's built-in `yamlls` entry names. omp does not
 * ship the server, so the artifact config runs a portable Bun launcher that
 * prefers a provisioned yaml-language-server 2.0.0 and falls back to
 * `bun x` with a writable temp cache.
 */
export const YAML_LSP_BINARY = "yaml-language-server";

/** The pinned YAML language server package launched for artifact validation. */
export const YAML_LSP_SPEC = "yaml-language-server@2.0.0";

/** The launcher command used to run the pinned YAML language server. */
export const YAML_LSP_COMMAND = "bun";

/** The launcher script that runs the pinned YAML language server over stdio via bun. */
export function yamlLspLauncherScript(): string {
  return scriptPath("src/harness/lsp/yaml-server.ts", "bin/yaml-server.js");
}

/**
 * Normalizes a glob path for use as an LSP fileMatch pattern: Windows
 * backslashes become forward slashes (POSIX-leading-slash paths are left
 * alone), a UNC authority is lower-cased, a drive letter is lower-cased, and
 * `#`/`?` -- which `file:` URIs treat specially -- are percent-escaped.
 * `*` wildcards are preserved.
 */
export function lspGlobPath(globPath: string): string {
  const isDrive = /^[A-Za-z]:/.test(globPath);
  const isUnc = globPath.startsWith("\\\\") || globPath.startsWith("//");
  const isWindowsStyle =
    isDrive || isUnc || (!globPath.startsWith("/") && globPath.includes("\\"));
  const normalized = isWindowsStyle ? globPath.replaceAll("\\", "/") : globPath;
  const escapeFragment = (value: string): string =>
    value.replaceAll("#", "%23").replaceAll("?", "%3F");
  if (normalized.startsWith("//")) {
    const rest = normalized.slice(2);
    const slash = rest.indexOf("/");
    const authority = slash === -1 ? rest : rest.slice(0, slash);
    const tail = slash === -1 ? "" : rest.slice(slash);
    return `//${authority.toLowerCase()}${escapeFragment(tail)}`;
  }
  if (/^[A-Za-z]:/.test(normalized)) {
    return (
      normalized.charAt(0).toLowerCase() + escapeFragment(normalized.slice(1))
    );
  }
  return escapeFragment(normalized);
}

/** Percent-encodes one path segment, keeping `*` wildcards intact. */
function encodeRawSegment(segment: string): string {
  return segment
    .split("*")
    .map((part) => encodeURIComponent(part))
    .join("*");
}

/**
 * The fully percent-encoded form of a glob path: the same slash and UNC
 * authority normalization as `lspGlobPath`, each path segment encoded with
 * `encodeRawSegment`, and a drive colon kept literal.
 */
function rawGlobPath(globPath: string): string {
  const isDrive = /^[A-Za-z]:/.test(globPath);
  const isUnc = globPath.startsWith("\\\\") || globPath.startsWith("//");
  const isWindowsStyle =
    isDrive || isUnc || (!globPath.startsWith("/") && globPath.includes("\\"));
  const normalized = isWindowsStyle ? globPath.replaceAll("\\", "/") : globPath;
  if (normalized.startsWith("//")) {
    const rest = normalized.slice(2);
    const slash = rest.indexOf("/");
    const authority = slash === -1 ? rest : rest.slice(0, slash);
    const tail = slash === -1 ? "" : rest.slice(slash);
    const encodedTail = tail
      .split("/")
      .map((segment) => encodeRawSegment(segment))
      .join("/");
    return `//${authority.toLowerCase()}${encodedTail}`;
  }
  if (/^[A-Za-z]:/.test(normalized)) {
    const encodedRest = normalized
      .slice(2)
      .split("/")
      .map((segment) => encodeRawSegment(segment))
      .join("/");
    return `${normalized.slice(0, 2)}${encodedRest}`;
  }
  return normalized
    .split("/")
    .map((segment) => encodeRawSegment(segment))
    .join("/");
}

/**
 * The glob patterns for a path, canonical form first: `lspGlobPath`, then the
 * fully encoded `rawGlobPath`; for a Windows drive path also the opposite-case
 * raw variant and the `%3A` drive-colon variants of the raw forms, as clients
 * differ in which form they match.
 */
function lspGlobPatterns(globPath: string): string[] {
  const canonical = lspGlobPath(globPath);
  const raw = rawGlobPath(globPath);
  const patterns = [canonical, raw];
  if (/^[A-Za-z]:/.test(raw)) {
    const first = raw.charAt(0);
    const opposite =
      first === first.toLowerCase()
        ? first.toUpperCase() + raw.slice(1)
        : first.toLowerCase() + raw.slice(1);
    patterns.push(
      opposite,
      raw.replace(":", "%3A"),
      opposite.replace(":", "%3A"),
    );
  }
  return [...new Set(patterns)];
}

/**
 * The schema URI key for a schema path: a path containing `#` would be read
 * as a fragment by `file:` URL parsers, so it is converted to a `file:` URL
 * (which percent-encodes the `#`); clean paths stay as-is.
 */
function schemaKey(schemaPath: string): string {
  return schemaPath.includes("#") ? pathToFileURL(schemaPath).href : schemaPath;
}

/**
 * The bun launcher on PATH, if any. Resolved against the current PATH so a
 * launch sees the environment it will hand to omp, not Bun's startup snapshot.
 */
export function yamlLspLauncher(): string | undefined {
  const pathEnv = process.env.PATH;
  if (!pathEnv) return undefined;
  return Bun.which(YAML_LSP_COMMAND, { PATH: pathEnv }) ?? undefined;
}

/** Canonical config inside the artifact folder, readable by any cwd-rooted harness or editor. */
export function artifactLspConfigPath(goalDir: string): string {
  return path.join(goalDir, ".omp", "lsp.json");
}

/** The frontmatter server omp starts for task files; Markdown is not a YAML document. */
function frontmatterServerScript(): string {
  return scriptPath("src/harness/lsp/frontmatter.ts", "bin/frontmatter.js");
}

/**
 * One omp LSP config for the artifact folder: the kernel schemas cover the
 * YAML artifacts, and the frontmatter server covers task files, whose
 * Markdown body yamlls would validate as a second YAML document.
 */
export function artifactLspConfig(
  goalDir: string,
  recordsDir: string,
  declaredOutcomes: string[] = [],
): Record<string, unknown> {
  const dir = path.resolve(goalDir);
  const schemas = goalSchemasDir(dir);
  return {
    servers: {
      // omp's built-in yamlls would also run, with the schema store on and no
      // artifact schemas; our entry owns YAML validation for the goal.
      yamlls: { disabled: true },
      "factory-artifacts": {
        command: YAML_LSP_COMMAND,
        args: [yamlLspLauncherScript(), YAML_LSP_SPEC, "--stdio"],
        fileTypes: [".yaml", ".yml"],
        // The config is installed into whichever cwd runs the turn; "." is that cwd.
        rootMarkers: ["."],
        settings: {
          yaml: {
            validate: true,
            schemaStore: { enable: false },
            schemas: {
              [schemaKey(path.join(schemas, "outcome.schema.json"))]: [
                ...lspGlobPatterns(path.join(recordsDir, "**/outcome.yaml")),
                ...lspGlobPatterns(path.join(recordsDir, "**/outcome/*.yaml")),
                ...declaredOutcomes.flatMap((outcome) =>
                  lspGlobPatterns(outcome),
                ),
              ],
              [schemaKey(path.join(schemas, "hold.schema.json"))]: [
                ...lspGlobPatterns(path.join(dir, "mailbox/holds/*.yaml")),
              ],
              [schemaKey(path.join(schemas, "class.schema.json"))]: [
                ...lspGlobPatterns(path.join(dir, "class.yaml")),
              ],
              [schemaKey(path.join(schemas, "infra.schema.json"))]: [
                ...lspGlobPatterns(path.join(dir, "infra.yaml")),
              ],
            },
          },
        },
      },
      "factory-task-frontmatter": {
        command: process.execPath,
        // Scopes the server to this goal's task directory: an unrelated
        // `tasks/` elsewhere in the repository is not a task artifact.
        args: [frontmatterServerScript(), path.join(dir, "tasks")],
        fileTypes: [".md"],
        rootMarkers: ["."],
      },
    },
  };
}

/** Writes the schemas and the canonical config into the goal's artifact folder, scoping outcome validation to `recordsDir`. */
// flow-declared record-relative paths mapped as `recordsDir/**/<path>` before any record exists.
export async function writeArtifactLsp(
  goalDir: string,
  recordsDir: string,
  flowOutcomePaths: string[] = [],
): Promise<ArtifactLspFiles> {
  const dir = path.resolve(goalDir);
  const schemas = writeKernelSchemas(goalSchemasDir(dir));
  const config = artifactLspConfigPath(dir);
  // A declared outcome path is only knowable from its record's started.yaml;
  // scan the ones that exist at write time (a launch rewrites this config).
  // Flow-declared paths cover pre-record launches.
  const declared: string[] = [];
  try {
    for (const entry of await fs.promises.readdir(recordsDir, {
      recursive: true,
      withFileTypes: true,
    })) {
      if (!entry.isFile() || entry.name !== "started.yaml") continue;
      const startedPath = path.join(
        path.isAbsolute(entry.parentPath)
          ? entry.parentPath
          : path.join(recordsDir, entry.parentPath),
        entry.name,
      );
      const started = (await readYaml(startedPath)) as {
        outcomePath?: unknown;
      } | null;
      if (typeof started?.outcomePath === "string")
        declared.push(
          path.join(path.dirname(startedPath), started.outcomePath),
        );
    }
  } catch {
    // No records directory yet: the outcome/*.yaml globs still apply.
  }
  const seen = new Set(declared);
  for (const outcomePath of flowOutcomePaths) {
    if (!outcomePath) continue;
    const glob = path.join(path.resolve(recordsDir), "**", outcomePath);
    if (!seen.has(glob)) {
      seen.add(glob);
      declared.push(glob);
    }
  }
  const content = `${JSON.stringify(
    artifactLspConfig(dir, recordsDir, declared),
    null,
    2,
  )}\n`;
  await writeTextAtomic(config, content);
  return { config, schemas };
}
