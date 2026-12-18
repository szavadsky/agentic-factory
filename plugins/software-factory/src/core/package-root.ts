/**
 * The plugin root and the scripts inside it, resolved the same way in a
 * source checkout and in a packed release. A bundle sits in `<pack>/bin`, so
 * walking up from `import.meta.dir` lands on the same marker files either way
 * (`package.json` in a checkout or exported package, the shipped default config in a pack).
 */

import fs from "node:fs";
import path from "node:path";

function isPackageRoot(dir: string): boolean {
  return (
    fs.existsSync(path.join(dir, "package.json")) ||
    fs.existsSync(path.join(dir, "config", "process.yaml"))
  );
}

/**
 * The nearest marked ancestor. A bundle built elsewhere (a test stub's
 * helper) has none and resolves to its own directory: importing must not
 * throw, and an asset read from there fails naming the missing path.
 */
function findPackageRoot(start: string): string {
  let dir = path.resolve(start);
  for (;;) {
    if (isPackageRoot(dir)) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return path.resolve(start);
    dir = parent;
  }
}

/** The directory holding `config/`, `prompts/`, `bin/` and the other shipped assets. */
export const packageRoot = findPackageRoot(import.meta.dir);

/**
 * A companion script spawned as its own process: the bundled copy in a
 * release, the source file in a checkout.
 */
export function scriptPath(sourceRel: string, bundledRel: string): string {
  const bundled = path.join(packageRoot, bundledRel);
  return fs.existsSync(bundled) ? bundled : path.join(packageRoot, sourceRel);
}

/** The CLI entry script: `bin/factory.js` in a release, `bin/factory.ts` in a checkout. */
export function cliEntryPath(): string {
  const bundled = path.join(packageRoot, "bin", "factory.js");
  return fs.existsSync(bundled)
    ? bundled
    : path.join(packageRoot, "bin", "factory.ts");
}

/**
 * The `plugin.json` manifest naming this plugin, wherever it sits under the
 * package root. Located by shape (the one manifest naming this plugin)
 * rather than by its fixed directory name, which is a harness product name
 * the real-names gate keeps out of `src/`.
 */
export function pluginManifestPath(): string | undefined {
  try {
    for (const entry of fs.readdirSync(packageRoot)) {
      const candidate = path.join(packageRoot, entry, "plugin.json");
      try {
        const parsed: unknown = JSON.parse(fs.readFileSync(candidate, "utf8"));
        if (
          parsed !== null &&
          typeof parsed === "object" &&
          (parsed as { name?: unknown }).name === "software-factory"
        ) {
          return candidate;
        }
      } catch {
        continue;
      }
    }
  } catch {
    return undefined;
  }
  return undefined;
}
