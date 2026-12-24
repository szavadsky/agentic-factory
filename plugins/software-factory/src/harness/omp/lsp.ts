import fs from "node:fs";
import path from "node:path";
import { git } from "../../core/git/exec.js";
import { writeTextAtomic } from "../../core/atomic-write.js";
import { readText } from "../../core/records/io.js";
import { isJsonObject } from "../../kernel/json-schema.js";
import type {
  ArtifactLspConfigFile,
  ArtifactLspServer,
} from "../../kernel/artifact-lsp-types.js";

/**
 * Where a turn's cwd receives the artifact LSP config. Hidden and
 * lower-precedence than a user's `.omp/lsp.json`, so an operator config keeps
 * winning and both merge; omp reads LSP config from the session cwd only.
 */
export function turnLspConfigPath(cwd: string): string {
  return path.join(cwd, ".omp", ".lsp.json");
}

/**
 * Locally ignores the installed config. It is harness plumbing, not repository
 * content: keeping it ignored leaves `git status` clean and
 * lets the merge queue's `clean -fd` preserve it. One line in the clone's
 * `.git/info/exclude` (worktrees share it), written once.
 */
async function ignoreInstalledConfig(cwd: string): Promise<void> {
  const resolved = await git(cwd, ["rev-parse", "--git-path", "info/exclude"], {
    allowFail: true,
  });
  if (resolved.code !== 0) return;
  const file = path.resolve(cwd, resolved.stdout.trim());
  const entry = ".omp/.lsp.json";
  let content = "";
  try {
    content = await readText(file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  if (content.split(/\r?\n/).includes(entry)) return;
  await fs.promises.mkdir(path.dirname(file), { recursive: true });
  await fs.promises.appendFile(
    file,
    `${content && !content.endsWith("\n") ? "\n" : ""}${entry}\n`,
    "utf8",
  );
}

function isStringArray(value: unknown): value is string[] {
  return (
    Array.isArray(value) && value.every((entry) => typeof entry === "string")
  );
}

/** Validates one harness-agnostic server entry and keeps only its neutral fields. */
function artifactServer(
  name: string,
  value: unknown,
  configPath: string,
): ArtifactLspServer {
  if (
    !isJsonObject(value) ||
    typeof value.command !== "string" ||
    value.command.length === 0 ||
    !isStringArray(value.args) ||
    !isStringArray(value.fileTypes) ||
    value.fileTypes.length === 0 ||
    (value.settings !== undefined && !isJsonObject(value.settings))
  ) {
    throw new Error(
      `${configPath}: artifact LSP server "${name}" is malformed`,
    );
  }
  return {
    command: value.command,
    args: value.args,
    fileTypes: value.fileTypes,
    ...(value.settings === undefined ? {} : { settings: value.settings }),
  };
}

function parseArtifactLspConfig(
  configPath: string,
  text: string,
): ArtifactLspConfigFile {
  const parsed: unknown = JSON.parse(text);
  if (!isJsonObject(parsed) || !isJsonObject(parsed.servers)) {
    throw new Error(`${configPath}: artifact LSP config has no servers map`);
  }
  const servers: Record<string, ArtifactLspServer> = {};
  for (const [name, server] of Object.entries(parsed.servers)) {
    servers[name] = artifactServer(name, server, configPath);
  }
  return { servers };
}

/**
 * Translates the harness-agnostic config into omp's dialect. omp's built-in
 * `yamlls` entry would double-validate with the schema store on and no
 * artifact schemas, so it is disabled; every artifact server is rooted at the
 * turn's cwd (".").
 */
export function ompLspConfig(
  config: ArtifactLspConfigFile,
): Record<string, unknown> {
  const servers: Record<string, Record<string, unknown>> = {
    yamlls: { disabled: true },
  };
  for (const [name, server] of Object.entries(config.servers)) {
    servers[name] = { ...server, rootMarkers: ["."] };
  }
  return { servers };
}

/**
 * Installs the artifact LSP config into a turn's cwd as omp reads it: the
 * harness-agnostic config is translated via {@link ompLspConfig} and written
 * to `<cwd>/.omp/.lsp.json`. A missing or malformed source is an error: a turn
 * must not run half-configured.
 */
export async function installLspConfig(
  cwd: string,
  configPath: string,
): Promise<string> {
  const target = turnLspConfigPath(cwd);
  const tracked = await git(
    cwd,
    ["ls-files", "--error-unmatch", "--", ".omp/.lsp.json"],
    { allowFail: true },
  );
  if (tracked.code === 0) {
    throw new Error(
      `${path.join(cwd, ".omp/.lsp.json")} is tracked: the artifact LSP config would overwrite repository content; untrack it or move it aside`,
    );
  }
  const content = `${JSON.stringify(
    ompLspConfig(
      parseArtifactLspConfig(configPath, await readText(configPath)),
    ),
    null,
    2,
  )}\n`;
  await ignoreInstalledConfig(cwd);
  try {
    if ((await readText(target)) === content) return target;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  await writeTextAtomic(target, content);
  return target;
}
