/** Reading the harness-agnostic artifact LSP config. */

import { readText } from "../../core/records/io.js";
import type { ArtifactLspServer } from "../../kernel/artifact-lsp-types.js";
import { isJsonObject } from "../../kernel/json-schema.js";

function isStringArray(value: unknown): value is string[] {
  return (
    Array.isArray(value) && value.every((entry) => typeof entry === "string")
  );
}

/** Validates one server entry and keeps only its harness-agnostic fields. */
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

/**
 * The servers one artifact LSP config declares. A missing or malformed file is
 * an error: a turn must not run half-configured.
 */
export async function readArtifactLspServers(
  configPath: string,
): Promise<Record<string, ArtifactLspServer>> {
  const parsed: unknown = JSON.parse(await readText(configPath));
  if (!isJsonObject(parsed) || !isJsonObject(parsed.servers)) {
    throw new Error(`${configPath}: artifact LSP config has no servers map`);
  }
  return Object.fromEntries(
    Object.entries(parsed.servers).map(([name, server]) => [
      name,
      artifactServer(name, server, configPath),
    ]),
  );
}
