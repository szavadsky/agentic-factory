/**
 * Writes the `CHANGELOG.md` section of one version as GitHub release notes.
 * Usage: bun scripts/release-notes.ts <version> <out-file> [--root <repo>].
 */

import fs from "node:fs";
import path from "node:path";
import { changelogSection } from "./release-prepare.js";

const [version, outFile, flag, rootArg] = process.argv.slice(2);
if (version === undefined || outFile === undefined) {
  console.error(
    "usage: bun scripts/release-notes.ts <version> <out-file> [--root <repo>]",
  );
  process.exit(1);
}
const root = flag === "--root" && rootArg !== undefined ? rootArg : ".";
const section = changelogSection(
  fs.readFileSync(path.join(root, "CHANGELOG.md"), "utf8"),
  version,
);
if (section === undefined || section.trim() === "") {
  console.error(`CHANGELOG.md has no "## ${version}" section`);
  process.exit(1);
}
fs.writeFileSync(outFile, `${section}\n`);
