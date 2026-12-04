/** A test repo's process-layer override as untyped YAML. */

import fs from "node:fs";
import path from "node:path";
import yaml from "yaml";

/** The repo's process-layer override as untyped YAML. */
export function readProcess(repoDir: string): Record<string, unknown> {
  return yaml.parse(
    fs.readFileSync(path.join(repoDir, ".factory/process.yaml"), "utf8"),
  ) as Record<string, unknown>;
}

/** Replaces the repo's process-layer override. */
export function writeProcess(
  repoDir: string,
  data: Record<string, unknown>,
): void {
  fs.writeFileSync(
    path.join(repoDir, ".factory/process.yaml"),
    yaml.stringify(data),
    "utf8",
  );
}
