/**
 * Harness config files declared as opaque data in a harness entry. A file
 * without a `path` is rendered into the factory's state directory, named by
 * its content, and reaches the harness through its `{config.<name>}` token; a
 * file with a `path` is installed into the turn's cwd and git-ignored there.
 */

import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";
import { writeTextAtomic } from "../core/atomic-write.js";
import { isENOENT } from "../core/fs.js";
import { git } from "../core/git/exec.js";
import { isJsonObject } from "../kernel/json-schema.js";
import type { ArtifactLspServer } from "../kernel/artifact-lsp-types.js";
import type {
  HarnessConfigFile,
  LocalConfigOptions,
} from "./local-config-types.js";
import { readArtifactLspServers } from "./lsp/artifact-servers.js";

const CONFIG_TOKEN = /\{config\.([A-Za-z0-9_-]+)\}/g;
const HASH_CHARS = 16;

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

async function readIfPresent(file: string): Promise<string | undefined> {
  try {
    return await fs.promises.readFile(file, "utf8");
  } catch (error) {
    if (isENOENT(error)) return undefined;
    throw error;
  }
}

/** The clone's `info/exclude`, which its worktrees share, and the line hiding one installed file. */
interface IgnoreList {
  file: string;
  content: string;
  line: string;
}

/** Absent outside a git checkout. */
async function ignoreList(
  cwd: string,
  relative: string,
): Promise<IgnoreList | undefined> {
  const resolved = await git(
    cwd,
    ["rev-parse", "--git-path", "info/exclude", "--show-prefix"],
    { allowFail: true },
  );
  if (resolved.code !== 0) return undefined;
  const [exclude = "", prefix = ""] = resolved.stdout.split(/\r?\n/);
  const file = path.resolve(cwd, exclude);
  const rooted = `${prefix}${relative}`;
  return {
    file,
    content: (await readIfPresent(file)) ?? "",
    // A pattern without a slash would match in every directory.
    line: rooted.includes("/") ? rooted : `/${rooted}`,
  };
}

/** Whether the factory installed the file before: only it writes the line. */
function isListed({ content, line }: IgnoreList): boolean {
  return content.split(/\r?\n/).includes(line);
}

async function addToIgnoreList({
  file,
  content,
  line,
}: IgnoreList): Promise<void> {
  await fs.promises.mkdir(path.dirname(file), { recursive: true });
  await fs.promises.appendFile(
    file,
    `${content && !content.endsWith("\n") ? "\n" : ""}${line}\n`,
    "utf8",
  );
}

async function isTracked(cwd: string, relative: string): Promise<boolean> {
  const listed = await git(
    cwd,
    ["ls-files", "--error-unmatch", "--", relative],
    { allowFail: true },
  );
  return listed.code === 0;
}

/** The deepest existing ancestor of `file`, links resolved. */
async function realAncestor(file: string): Promise<string> {
  const parent = path.dirname(file);
  try {
    return await fs.promises.realpath(parent);
  } catch (error) {
    if (!isENOENT(error) || parent === file) throw error;
    return realAncestor(parent);
  }
}

/** A linked directory can lead a relative path out of the cwd; writing there would change shared files. */
async function assertInside(cwd: string, target: string): Promise<void> {
  const root = await fs.promises.realpath(cwd);
  const relative = path.relative(root, await realAncestor(target));
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new Error(
      `${target} leads outside ${cwd} through a link; the harness config is not installed there`,
    );
  }
}

/**
 * Installs one config at its path under the turn's cwd, git-ignored there, so
 * `git status` stays clean and the merge queue's `clean -fd` keeps it. Never
 * replaces a file the repository or the user owns.
 */
async function installInCwd(
  cwd: string,
  relative: string,
  text: string,
): Promise<void> {
  const target = path.join(cwd, relative);
  await assertInside(cwd, target);
  if (await isTracked(cwd, relative)) {
    throw new Error(
      `${target} is tracked: the harness config would overwrite repository content; untrack it or move it aside`,
    );
  }
  const ignore = await ignoreList(cwd, relative);
  const current = await readIfPresent(target);
  if (ignore && !isListed(ignore)) {
    if (current !== undefined && current !== text) {
      throw new Error(
        `${target} is not the factory's: the harness config would overwrite it; move it aside`,
      );
    }
    await addToIgnoreList(ignore);
  }
  if (current !== text) await writeTextAtomic(target, text);
}

/** Removes a config an earlier launch installed, so the harness stops reading it. */
async function removeInstalled(cwd: string, relative: string): Promise<void> {
  const target = path.join(cwd, relative);
  if ((await readIfPresent(target)) === undefined) return;
  await assertInside(cwd, target);
  const ignore = await ignoreList(cwd, relative);
  if (!ignore || !isListed(ignore) || (await isTracked(cwd, relative))) return;
  await fs.promises.rm(target, { force: true });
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
        await removeInstalled(cwd, file.path);
      } else {
        await installInCwd(cwd, file.path, text);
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
    const hash = createHash("sha256")
      .update(text)
      .digest("hex")
      .slice(0, HASH_CHARS);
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
