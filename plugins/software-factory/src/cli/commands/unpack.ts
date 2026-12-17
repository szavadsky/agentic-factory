/** `factory unpack`: copy the shipped process config and prompts into a repo. */

import fs from "node:fs";
import path from "node:path";
import { walkFiles } from "../../core/files.js";
import { logger } from "../../core/logger.js";
import { hostOs } from "../../core/os/index.js";
import { packageRoot } from "../../kernel/config.js";
import type { ParsedArgs } from "../dispatch/types.js";

/** The shipped files an unpack copies, with destinations under repo. */
export function shippedEntries(
  repo: string,
  config: boolean,
  prompts: boolean,
): { source: string; destination: string }[] {
  const factoryDir = path.join(repo, ".factory");
  const entries: { source: string; destination: string }[] = [];
  if (config) {
    const source = path.join(packageRoot, "config", "process.yaml");
    if (!fs.existsSync(source)) {
      throw new Error(`shipped process config not found at ${source}`);
    }
    entries.push({
      source,
      destination: path.join(factoryDir, "process.yaml"),
    });
  }
  if (prompts) {
    const root = path.join(packageRoot, "prompts");
    if (!fs.existsSync(root)) {
      throw new Error(`shipped prompts directory not found at ${root}`);
    }
    for (const source of walkFiles(root, () => true)) {
      entries.push({
        source,
        destination: path.join(
          factoryDir,
          "prompts",
          path.relative(root, source),
        ),
      });
    }
  }
  return entries;
}

/** `unpack`: copy the shipped process config and prompts, skipping existing files. */
export function unpackCommand(parsed: ParsedArgs): number {
  if (parsed.promptsOnly && parsed.configOnly) {
    throw new Error("unpack takes --prompts-only or --config-only, not both");
  }
  const repo = path.resolve(parsed.repo);
  const entries = shippedEntries(repo, !parsed.promptsOnly, !parsed.configOnly);
  const written: string[] = [];
  const skipped: string[] = [];
  for (const { source, destination } of entries) {
    const relative = hostOs().repoPath(path.relative(repo, destination));
    if (fs.existsSync(destination) && !parsed.force) {
      skipped.push(relative);
      continue;
    }
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.copyFileSync(source, destination);
    written.push(relative);
  }
  for (const file of written) logger.info(file);
  for (const file of skipped) logger.info(`skipped ${file}`);
  logger.info(`unpack: ${written.length} written, ${skipped.length} skipped`);
  return 0;
}
