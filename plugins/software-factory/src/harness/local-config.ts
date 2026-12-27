/**
 * Harness config files declared as opaque data in a harness entry. A file
 * without a `path` is rendered into the factory's state directory, named by
 * its content, and reaches the harness through its `{config.<name>}` token; a
 * file with a `path` is installed into the turn's cwd and git-ignored there.
 */

import path from "node:path";
import YAML from "yaml";
import { writeTextAtomic } from "../core/atomic-write.js";
import { isJsonObject } from "../kernel/json-schema.js";
import type { ArtifactLspServer } from "../kernel/artifact-lsp-types.js";
import {
  installHash,
  installInCwd,
  readIfPresent,
  removeInstalled,
} from "./local-config-install.js";
import type {
  HarnessConfigFile,
  LocalConfigOptions,
} from "./local-config-types.js";
import { readArtifactLspServers } from "./lsp/artifact-servers.js";

const CONFIG_TOKEN = /\{config\.([A-Za-z0-9_-]+)\}/g;

/** The config names a text's `{config.<name>}` tokens use. */
export function configTokens(text: string): string[] {
  return [...text.matchAll(CONFIG_TOKEN)].flatMap((match) =>
    match[1] ? [match[1]] : [],
  );
}

/** `text` with every `{config.<name>}` token replaced by that file's path. */
export function expandConfigPaths(
  text: string,
  paths: Readonly<Record<string, string>> | undefined,
): string {
  return text.replace(CONFIG_TOKEN, (_token, name: string) => {
    const file = paths?.[name];
    if (file === undefined) {
      throw new Error(`harness config "${name}" is not declared`);
    }
    return file;
  });
}

/**
 * Fills `{key}` placeholders of an opaque template. A string that is only one
 * placeholder takes the value itself: a list spliced into a list, and nothing
 * at all when the value is absent. Unknown placeholders stay as written.
 */
export function fillTemplate(
  template: unknown,
  values: Readonly<Record<string, unknown>>,
): unknown {
  if (Array.isArray(template)) {
    return template.flatMap((item) => {
      const filled = fillTemplate(item, values);
      if (filled === undefined) return [];
      return typeof item === "string" && Array.isArray(filled)
        ? filled
        : [filled];
    });
  }
  if (isJsonObject(template)) {
    return Object.fromEntries(
      Object.entries(template).flatMap(([key, item]) => {
        const filled = fillTemplate(item, values);
        return filled === undefined ? [] : [[key, filled]];
      }),
    );
  }
  if (typeof template !== "string") return template;
  const whole = /^\{(\w+)\}$/.exec(template)?.[1];
  if (whole !== undefined && Object.hasOwn(values, whole)) return values[whole];
  return template.replace(/\{(\w+)\}/g, (token, key: string) =>
    typeof values[key] === "string" ? values[key] : token,
  );
}

/** Adds the artifact servers under the dotted key the harness reads them from. */
function addServers(
  content: Record<string, unknown>,
  lsp: NonNullable<HarnessConfigFile["lsp"]>,
  servers: Readonly<Record<string, ArtifactLspServer>>,
): void {
  let target = content;
  for (const key of lsp.at.split(".")) {
    const next = target[key];
    const child = isJsonObject(next) ? next : {};
    target[key] = child;
    target = child;
  }
  for (const [name, server] of Object.entries(servers)) {
    target[name] = fillTemplate(lsp.server, {
      command: server.command,
      args: server.args,
      fileTypes: server.fileTypes,
      settings: server.settings,
    });
  }
}

function serialize(
  file: HarnessConfigFile,
  content: Record<string, unknown>,
): string {
  return file.format === "json"
    ? `${JSON.stringify(content, null, 2)}\n`
    : YAML.stringify(content);
}

/** One harness entry's config files, written on demand before a turn or probe. */
export class LocalConfig {
  constructor(private readonly options: LocalConfigOptions) {}

  /**
   * Writes the files a run in `cwd` needs and returns the rendered ones by
   * name. A probe runs in a throwaway cwd, so it installs nothing there.
   */
  async write(
    cwd: string,
    options: { probe?: boolean } = {},
  ): Promise<Record<string, string>> {
    const paths: Record<string, string> = {};
    for (const [name, file] of Object.entries(this.options.files ?? {})) {
      if (file.path !== undefined && options.probe) continue;
      const text = await this.render(file);
      if (file.path === undefined) {
        if (text !== undefined)
          paths[name] = await this.writeState(name, file, text);
      } else if (text === undefined) {
        await removeInstalled(this.options.stateRoot, cwd, file.path);
      } else {
        await installInCwd(this.options.stateRoot, cwd, file.path, text);
      }
    }
    return paths;
  }

  /** The file's text, or undefined for an LSP-only install while LSP is off. */
  private async render(file: HarnessConfigFile): Promise<string | undefined> {
    const { lspConfig, retention } = this.options;
    if (file.lsp && file.path !== undefined && lspConfig === undefined) {
      return undefined;
    }
    const content = fillTemplate(file.content ?? {}, { retention }) as Record<
      string,
      unknown
    >;
    if (file.lsp && lspConfig !== undefined) {
      addServers(content, file.lsp, await readArtifactLspServers(lspConfig));
    }
    return serialize(file, content);
  }

  /** Content names the path, so a resumed launch finds the same agent command. */
  private async writeState(
    name: string,
    file: HarnessConfigFile,
    text: string,
  ): Promise<string> {
    const hash = installHash(text);
    const target = path.join(
      this.options.stateRoot,
      "harness-config",
      hash,
      `${name}.${file.format}`,
    );
    if ((await readIfPresent(target)) !== text)
      await writeTextAtomic(target, text);
    return target;
  }
}
