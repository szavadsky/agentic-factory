/** Per-layer content hashes for config reload. */

import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { expandHome } from "../../core/env.js";
import type { ConfigFiles, ConfigHashes } from "../types.js";
import { harnessProfileFiles } from "./harness-profiles.js";
import { readLayer } from "./load.js";

/** One file's content hash: missing and unreadable files hash as markers. */
function hashConfigFile(file: string): string {
  try {
    return createHash("sha256").update(fs.readFileSync(file)).digest("hex");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return "missing";
    return `unreadable:${code ?? "error"}`;
  }
}

/** The run-layer files that make one config, outermost first, `extends` followed. */
function runChainFiles(runFile: string): string[] {
  const chain: string[] = [];
  const seen = new Set<string>();
  let current: string | undefined = path.resolve(runFile);
  for (let depth = 0; depth < 20 && current !== undefined; depth += 1) {
    if (seen.has(current)) break;
    seen.add(current);
    chain.push(current);
    const data = readLayer(current).data;
    if (!data || typeof data !== "object" || Array.isArray(data)) break;
    const parent = (data as Record<string, unknown>).extends;
    if (typeof parent !== "string" || parent.trim() === "") break;
    current = path.resolve(path.dirname(current), expandHome(parent));
    if (!fs.existsSync(current)) {
      if (!seen.has(current)) chain.push(current);
      break;
    }
  }
  return chain;
}

/**
 * The three layers' content hashes: the repo file, the process default plus
 * override, and the run file with its `extends` chain and the harness profiles
 * it builds on (paths included).
 */
export function configContentHashes(files: ConfigFiles): ConfigHashes {
  const repo = hashConfigFile(files.repo);
  const processDefault = hashConfigFile(files.processDefault);
  const processOverride = hashConfigFile(files.processOverride);
  const process = createHash("sha256")
    .update(`${processDefault}\0${processOverride}`, "utf8")
    .digest("hex");
  const runParts = [
    ...runChainFiles(files.run),
    ...harnessProfileFiles(files.harnessProfiles),
  ]
    .map((file) => `${file}\0${hashConfigFile(file)}`)
    .join("\0");
  const run = createHash("sha256").update(runParts, "utf8").digest("hex");
  return { repo, process, run };
}
