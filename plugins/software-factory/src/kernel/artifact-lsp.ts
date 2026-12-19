import fs from "node:fs";
import path from "node:path";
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
 * Normalizes a Windows drive or UNC path for use as an LSP fileMatch glob:
 * forward slashes, preserving drive letter case. POSIX paths are untouched,
 * as LSP glob matching on Windows does not accept backslashes.
 */
export function lspGlobPath(globPath: string): string {
  const isDrive = /^[A-Za-z]:/.test(globPath);
  const isUnc = globPath.startsWith("\\\\") || globPath.startsWith("//");
  const isWindowsStyle =
    isDrive || isUnc || (!globPath.startsWith("/") && globPath.includes("\\"));
  if (!isWindowsStyle) return globPath;
  const normalized = globPath.replaceAll("\\", "/");
  return normalized;
}

/**
 * The `lspGlobPath` variants for a glob: for a Windows drive path, both drive
 * letter cases and each with the drive colon percent-encoded, as clients
 * differ in which form they match; otherwise just the normalized path.
 */
function lspGlobPatterns(globPath: string): string[] {
  const base = lspGlobPath(globPath);
  if (!/^[A-Za-z]:/.test(base)) return [base];
  const lowercased = base.charAt(0).toLowerCase() + base.slice(1);
  return [
    ...new Set([
      base,
      lowercased,
      base.replace(":", "%3A"),
      lowercased.replace(":", "%3A"),
    ]),
  ];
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
              [path.join(schemas, "outcome.schema.json")]: [
                ...lspGlobPatterns(path.join(recordsDir, "**/outcome.yaml")),
                ...lspGlobPatterns(path.join(recordsDir, "**/outcome/*.yaml")),
                ...declaredOutcomes.flatMap((outcome) =>
                  lspGlobPatterns(outcome),
                ),
              ],
              [path.join(schemas, "hold.schema.json")]: [
                ...lspGlobPatterns(path.join(dir, "mailbox/holds/*.yaml")),
              ],
              [path.join(schemas, "class.schema.json")]: [
                ...lspGlobPatterns(path.join(dir, "class.yaml")),
              ],
              [path.join(schemas, "infra.schema.json")]: [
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
