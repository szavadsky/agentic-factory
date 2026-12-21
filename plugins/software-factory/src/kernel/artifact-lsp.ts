import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { readYaml, writeTextAtomic } from "../core/records/io.js";
import { scriptPath } from "../core/package-root.js";
import { goalSchemasDir } from "./outcome-schemas.js";
import { writeKernelSchemas } from "./schemas.js";
import type { ArtifactLspFiles } from "./artifact-lsp-types.js";
import type { FieldDescriptionSource } from "./field-descriptions-types.js";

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

/** One literal segment of a picomatch pattern, with its path separators and glob syntax. */
interface LiteralGlobPart {
  kind: "literal";
  value: string;
}

/** One intentional wildcard operator (`*` or `**`) in a pattern segment. */
interface WildcardGlobPart {
  kind: "wildcard";
  value: "*" | "**";
}

type GlobPart = LiteralGlobPart | WildcardGlobPart;
type GlobSegment = readonly GlobPart[];

/** One literal filesystem path rendered for the canonical and raw URI matcher forms. */
interface LiteralGlobPair {
  canonical: string;
  raw: string;
  drive?: string;
}

/** One path's literal components, split around any Windows drive or UNC authority. */
interface LiteralPathShape {
  kind: "drive" | "unc" | "posix" | "relative";
  drive?: string;
  authority?: string;
  segments: string[];
}

const GLOBSTAR_SEGMENT: GlobSegment = [{ kind: "wildcard", value: "**" }];
const GLOB_METACHARACTERS = /[\\*?[\](){}!+@|^$]/g;
const RAW_URI_SAFE = /[A-Za-z0-9\-._!$&'()*+,;=:@]/;

function literalPart(value: string): GlobPart {
  return { kind: "literal", value };
}

function wildcardPart(value: "*" | "**"): GlobPart {
  return { kind: "wildcard", value };
}

function exactSegment(value: string): GlobSegment {
  return [literalPart(value)];
}

/** Escapes picomatch syntax so a literal path token names only itself. */
function escapeGlobLiteral(value: string): string {
  return value.replace(GLOB_METACHARACTERS, (char) => `\\${char}`);
}

/** Canonical URI path token: percent-escape `#`/`?`, then escape matcher syntax. */
function canonicalLiteralSegment(segment: string): string {
  return escapeGlobLiteral(
    segment.replaceAll("#", "%23").replaceAll("?", "%3F"),
  );
}

/**
 * Raw path token as pathToFileURL serializes it: encode everything outside
 * the URL path-safe set (including `~`, which pathToFileURL percent-encodes),
 * then escape any matcher syntax that remains (`!`, parentheses, `+`, `@`,
 * `*`, `$`, etc.).
 */
function rawLiteralSegment(segment: string): string {
  let encoded = "";
  for (const char of segment) {
    if (RAW_URI_SAFE.test(char)) encoded += char;
    else if (char === "~") encoded += "%7E";
    else encoded += encodeURIComponent(char);
  }
  return escapeGlobLiteral(encoded);
}

/** Splits a literal filesystem path into drive/UNC root and literal path segments. */
function literalPathShape(value: string): LiteralPathShape {
  const windowsStyle =
    /^[A-Za-z]:/.test(value) ||
    value.startsWith("\\\\") ||
    value.startsWith("//") ||
    (!value.startsWith("/") && value.includes("\\"));
  const slashed = windowsStyle ? value.replaceAll("\\", "/") : value;
  if (slashed.startsWith("//")) {
    const rest = slashed.slice(2);
    const slash = rest.indexOf("/");
    const authority = slash === -1 ? rest : rest.slice(0, slash);
    const tail = slash === -1 ? "" : rest.slice(slash);
    return {
      kind: "unc",
      authority,
      segments: tail.split("/").filter(Boolean),
    };
  }
  if (/^[A-Za-z]:/.test(slashed)) {
    return {
      kind: "drive",
      drive: slashed.charAt(0),
      segments: slashed.slice(2).split("/").filter(Boolean),
    };
  }
  if (slashed.startsWith("/")) {
    return {
      kind: "posix",
      segments: slashed.slice(1).split("/").filter(Boolean),
    };
  }
  return { kind: "relative", segments: slashed.split("/").filter(Boolean) };
}

/** Renders a literal filesystem path for both canonical and raw URI matching. */
function literalGlobPair(value: string): LiteralGlobPair {
  const shape = literalPathShape(value);
  const canonicalSegments = shape.segments.map(canonicalLiteralSegment);
  const rawSegments = shape.segments.map(rawLiteralSegment);
  if (shape.kind === "drive") {
    const drive = shape.drive ?? "C";
    return {
      drive,
      canonical: `${drive.charAt(0).toLowerCase()}:/${canonicalSegments.join("/")}`,
      raw: `${drive}:/${rawSegments.join("/")}`,
    };
  }
  if (shape.kind === "unc") {
    const authority = escapeGlobLiteral((shape.authority ?? "").toLowerCase());
    return {
      canonical: `//${authority}/${canonicalSegments.join("/")}`,
      raw: `//${authority}/${rawSegments.join("/")}`,
    };
  }
  if (shape.kind === "posix") {
    return {
      canonical: `/${canonicalSegments.join("/")}`,
      raw: `/${rawSegments.join("/")}`,
    };
  }
  return {
    canonical: canonicalSegments.join("/"),
    raw: rawSegments.join("/"),
  };
}

/**
 * The canonical, URI-escaped, matcher-escaped form of a literal filesystem
 * path. Wildcards are literal here; pattern builders add intentional `**` and
 * `*` segments separately.
 */
export function lspGlobPath(literalPath: string): string {
  return literalGlobPair(literalPath).canonical;
}

/** Renders one pattern segment, escaping literal tokens and preserving intentional wildcards. */
function renderSegment(
  segment: GlobSegment,
  mode: "canonical" | "raw",
): string {
  return segment
    .map((part) => {
      if (part.kind === "wildcard") return part.value;
      return mode === "canonical"
        ? canonicalLiteralSegment(part.value)
        : rawLiteralSegment(part.value);
    })
    .join("");
}

/** Appends intentional pattern segments to an already-rendered literal base path. */
function joinPattern(
  prefix: string,
  segments: readonly GlobSegment[],
  mode: "canonical" | "raw",
): string {
  if (segments.length === 0) return prefix;
  const suffix = segments
    .map((segment) => renderSegment(segment, mode))
    .join("/");
  if (prefix === "") return suffix;
  return prefix.endsWith("/") ? `${prefix}${suffix}` : `${prefix}/${suffix}`;
}

/**
 * Builds all matcher forms for one literal base path plus intentional pattern
 * segments: canonical form first, then raw URI form, and for drive paths the
 * opposite drive case and `%3A`-colon variants used by other LSP clients.
 */
function globPatterns(
  base: LiteralGlobPair,
  segments: readonly GlobSegment[],
): string[] {
  const canonical = joinPattern(base.canonical, segments, "canonical");
  const raw = joinPattern(base.raw, segments, "raw");
  const patterns = [canonical, raw];
  if (base.drive) {
    const upperRaw = raw.charAt(0).toUpperCase() + raw.slice(1);
    const lowerRaw = raw.charAt(0).toLowerCase() + raw.slice(1);
    patterns.push(
      upperRaw,
      lowerRaw,
      canonical.replace(":", "%3A"),
      raw.replace(":", "%3A"),
      upperRaw.replace(":", "%3A"),
      lowerRaw.replace(":", "%3A"),
    );
  }
  return [...new Set(patterns)];
}

/** Splits a record-relative outcome path into literal pattern segments. */
function relativeLiteralSegments(relativePath: string): GlobSegment[] {
  const normalized = path.normalize(relativePath).replaceAll("\\", "/");
  return normalized
    .split("/")
    .filter((segment) => segment.length > 0 && segment !== ".")
    .map((segment) => exactSegment(segment));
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
  flowOutcomePaths: string[] = [],
): Record<string, unknown> {
  const dir = path.resolve(goalDir);
  const records = path.resolve(recordsDir);
  const schemas = goalSchemasDir(dir);
  const dirBase = literalGlobPair(dir);
  const recordsBase = literalGlobPair(records);
  const outcomePatterns = [
    ...globPatterns(recordsBase, [
      GLOBSTAR_SEGMENT,
      exactSegment("outcome.yaml"),
    ]),
    ...globPatterns(recordsBase, [
      GLOBSTAR_SEGMENT,
      exactSegment("outcome"),
      [wildcardPart("*"), literalPart(".yaml")],
    ]),
    ...declaredOutcomes.flatMap((outcome) => {
      const resolved = path.isAbsolute(outcome)
        ? outcome
        : path.join(records, outcome);
      return globPatterns(literalGlobPair(resolved), []);
    }),
    ...flowOutcomePaths
      .filter((outcomePath) => outcomePath.length > 0)
      .flatMap((outcomePath) =>
        globPatterns(recordsBase, [
          GLOBSTAR_SEGMENT,
          ...relativeLiteralSegments(outcomePath),
        ]),
      ),
  ];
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
                ...new Set(outcomePatterns),
              ],
              [schemaKey(path.join(schemas, "hold.schema.json"))]: globPatterns(
                dirBase,
                [
                  exactSegment("mailbox"),
                  exactSegment("holds"),
                  [wildcardPart("*"), literalPart(".yaml")],
                ],
              ),
              [schemaKey(path.join(schemas, "class.schema.json"))]:
                globPatterns(dirBase, [exactSegment("class.yaml")]),
              [schemaKey(path.join(schemas, "infra.schema.json"))]:
                globPatterns(dirBase, [exactSegment("infra.yaml")]),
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

/**
 * Writes the schemas and the canonical config into the goal's artifact
 * folder, scoping outcome validation to `recordsDir` and sourcing field
 * descriptions from `fieldSource` when provided.
 */
// flow-declared record-relative paths mapped as `recordsDir/**/<path>` before any record exists.
export async function writeArtifactLsp(
  goalDir: string,
  recordsDir: string,
  flowOutcomePaths: string[] = [],
  fieldSource?: FieldDescriptionSource,
): Promise<ArtifactLspFiles> {
  const dir = path.resolve(goalDir);
  const schemas = writeKernelSchemas(goalSchemasDir(dir), fieldSource);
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
          path.resolve(path.dirname(startedPath), started.outcomePath),
        );
    }
  } catch {
    // No records directory yet: the outcome/*.yaml globs still apply.
  }
  const seen = new Set<string>();
  const declaredUnique = declared.filter((outcomePath) => {
    if (seen.has(outcomePath)) return false;
    seen.add(outcomePath);
    return true;
  });
  const content = `${JSON.stringify(
    artifactLspConfig(dir, recordsDir, declaredUnique, flowOutcomePaths),
    null,
    2,
  )}\n`;
  await writeTextAtomic(config, content);
  return { config, schemas };
}
