/** Combined-parent containment ignore defaults and glob matcher. */

import type { ContainmentConfig } from "../types/config.js";

/**
 * Default ignore patterns for the multi-repo combined-parent containment walk.
 * Covers dot-prefixed entries (`.*`) plus common ecosystem cache and
 * build-output directories and files.
 */
export const DEFAULT_CONTAINMENT_IGNORE: readonly string[] = [
  ".*",
  // JavaScript / TypeScript
  "node_modules",
  "dist",
  "build",
  "coverage",
  "out",
  "*.tsbuildinfo",
  // Python
  "__pycache__",
  "*.pyc",
  "*.pyo",
  "*.pyd",
  "*.egg-info",
  "venv",
  "htmlcov",
  // JVM / Rust
  "target",
  // Go / C / C++ / .NET / Zig
  "bin",
  "obj",
  "cmake-build-*",
  "CMakeFiles",
  "CMakeCache.txt",
  "TestResults",
  "zig-out",
  // Bazel
  "bazel-*",
  // OS / Misc
  "Thumbs.db",
];

interface CompiledPattern {
  hasSlash: boolean;
  dirOnly: boolean;
  glob: Bun.Glob;
}

function compileIgnorePattern(raw: string): CompiledPattern | undefined {
  const dirOnly = raw.endsWith("/");
  const withoutTrailing = dirOnly ? raw.replace(/\/+$/, "") : raw;
  if (withoutTrailing === "") return undefined;
  const hasSlash = withoutTrailing.includes("/");
  const stripped = withoutTrailing.replace(/^\/+/, "");
  if (stripped === "") return undefined;
  // Bun.Glob treats a leading `!` as negation ("match anything except ...");
  // escape it so `!` is literal and no pattern ever acts as negation.
  const pattern = stripped.startsWith("!") ? `\\${stripped}` : stripped;
  return { hasSlash, dirOnly, glob: new Bun.Glob(pattern) };
}

/** Effective ignore patterns for a containment config (defaults + repo extensions, unless opted out). */
export function resolveContainmentIgnore(
  config?: ContainmentConfig,
): readonly string[] {
  const user = config?.ignore ?? [];
  if (config?.ignoreDefaults === false) return user;
  return user.length === 0
    ? DEFAULT_CONTAINMENT_IGNORE
    : [...DEFAULT_CONTAINMENT_IGNORE, ...user];
}

/**
 * Compiles containment ignore patterns into a combined-parent walk predicate.
 * Patterns without `/` match a single path segment (pruning matching dirs);
 * patterns with `/` match the combined-parent-relative path.
 */
export function compileContainmentIgnore(
  config?: ContainmentConfig,
): (rel: string, name: string, isDir: boolean) => boolean {
  const compiled = resolveContainmentIgnore(config)
    .map(compileIgnorePattern)
    .filter((entry): entry is CompiledPattern => entry !== undefined);
  if (compiled.length === 0) return () => false;
  return (rel, name, isDir) =>
    compiled.some((entry) => {
      if (entry.dirOnly && !isDir) return false;
      return entry.glob.match(entry.hasSlash ? rel : name);
    });
}
