/** Shared JSON allowlist loader for the lint gates. */

import fs from "node:fs";
import path from "node:path";

export function loadAllowlist(
  root: string,
  rel: string,
): Record<string, string> {
  const file = path.join(root, rel);
  if (!fs.existsSync(file)) return {};
  return JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, string>;
}
