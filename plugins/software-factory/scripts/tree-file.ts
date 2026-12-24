/**
 * Resolution of files above the package, shared by the tests that read them
 * and the cached launcher that keys on them.
 */
import fs from "node:fs";
import path from "node:path";

/**
 * A file of the tree under test, such as a repo-level script. The gate names
 * the tree in FACTORY_TREE_ROOT; a plain checkout resolves this package's own
 * repository. Undefined only for a package-only export with no tree named.
 *
 * A test reads above the package only through a direct `treeFile("…")` call
 * with a literal path under `TREE_INPUTS`: lint checks no other form, so any
 * other read can replay green from the suite cache.
 */
export function treeFile(rel: string): string | undefined {
  const tree = process.env.FACTORY_TREE_ROOT;
  const candidates = [
    ...(tree ? [path.join(tree, rel)] : []),
    path.resolve(import.meta.dir, "../../..", rel),
  ];
  return candidates.find((file) => fs.existsSync(file));
}
