import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";

const PACKAGE_ROOT = path.join(import.meta.dir, "..");
const ENTRYPOINT = "bin/factory.ts";

/**
 * Source files that are deliberately unreachable from the production
 * entrypoint. One reason per entry; an entry that becomes reachable is stale
 * and this test fails so the file is removed from the graph or from the list.
 */
const ALLOWLIST: Record<string, string> = {
  "src/harness/fake/fake-harness.ts":
    "test double: imported only by tests, never by production code",
  "src/harness/fake/index.ts":
    "test double barrel: imported only by tests, never by production code",
  "src/harness/fake/types.ts":
    "test double shapes: imported only by the fake harness, never by production code",
  "src/core/test-slots.ts":
    "host test-slot pool used by scripts/run-tests.ts, not imported by production",
  "src/core/test-slot-claims.ts":
    "test-slot claims: imported only by the slot pool, never by production code",
  "src/core/test-slots-types.ts":
    "slot pool shapes: imported only by the pool and its runner script, never by production code",
  "src/schema-check.ts":
    "standalone schema-validation entrypoint invoked by bun, not imported by production",
  "src/kernel/gate-roots.ts":
    "shared gate root resolution for the schema-check entrypoint and gate scripts, not imported by production",
  "src/harness/lsp/frontmatter.ts":
    "standalone LSP entrypoint spawned by path, not imported by production",
  "src/harness/lsp/yaml-server.ts":
    "standalone portable LSP launcher spawned by path, not imported by production",
  "src/harness/lsp/types.ts":
    "LSP protocol shapes: imported only by the frontmatter entrypoint, never by production code",
  "src/cli/commands/promote.ts":
    "bootstrap entrypoint scripts/promote.ts runs from the tree, not imported by production",
  "src/cli/commands/bootstrap-dispatch.ts":
    "bootstrap entrypoint scripts/bootstrap-dispatch.ts runs from the tree, not imported by production",
  "src/cli/commands/shakedown.ts":
    "bootstrap entrypoints scripts/shakedown-*.ts run from the tree, not imported by production",
  "src/core/os/window-observer-types.ts":
    "Windows window-observer core: exercised by tests; production wiring not yet landed",
  "src/core/os/window-observer.ts":
    "Windows window-observer core: exercised by tests; production wiring not yet landed",
  "src/core/os/window-seeds.ts":
    "Windows window-observer core: exercised by tests; production wiring not yet landed",
  "src/core/os/window-surfaces.ts":
    "Windows window-observer core: exercised by tests; production wiring not yet landed",
  "src/core/os/windows-window-api.ts":
    "Windows window-observer platform source: exercised by tests; production wiring not yet landed",
  "src/core/os/windows-window-observer.ts":
    "Windows window-observer platform source: exercised by tests; production wiring not yet landed",
  "src/core/os/windows-window-tracker.ts":
    "Windows window-observer platform source: exercised by tests; production wiring not yet landed",
  "src/core/os/windows-window-types.ts":
    "Windows window-observer platform source: exercised by tests; production wiring not yet landed",
  "src/core/os/console-wrapper.ts":
    "Windows hidden-console wrapper invoked by path from windows.ts, not imported statically",
  "src/harness/acpx/raw-launcher.ts":
    "standalone raw acpx agent launcher invoked by path from prepared config, not imported statically",
  "src/dashboard/server-entry.ts":
    "standalone dashboard HTTP server entrypoint spawned by path beside launches, not imported statically",
};

/** Matches `import … from "x"`, `export … from "x"`, including `import type`. */
const FROM_SPECIFIER =
  /(?:import|export)\s+(?:type\s+)?[^"']*?from\s*["']([^"']+)["']/g;
/** Matches bare side-effect imports: `import "x"`. */
const SIDE_EFFECT_SPECIFIER = /\bimport\s*["']([^"']+)["']/g;
/** Matches dynamic imports: `import("x")`. */
const DYNAMIC_SPECIFIER = /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g;

function relativeSpecifiers(source: string): string[] {
  const found: string[] = [];
  for (const regex of [
    FROM_SPECIFIER,
    SIDE_EFFECT_SPECIFIER,
    DYNAMIC_SPECIFIER,
  ]) {
    for (const match of source.matchAll(regex)) {
      if (match[1]!.startsWith(".")) found.push(match[1]!);
    }
  }
  return found;
}

/** Resolves a relative TypeScript specifier to a package-relative `.ts` path. */
function resolveSpecifier(
  fromFile: string,
  specifier: string,
): string | undefined {
  const base = path.join(path.dirname(fromFile), specifier);
  const candidates = base.endsWith(".ts")
    ? [base]
    : base.endsWith(".js")
      ? [base.slice(0, -".js".length) + ".ts"]
      : [`${base}.ts`, path.join(base, "index.ts")];
  return candidates.find((candidate) =>
    fs.existsSync(path.join(PACKAGE_ROOT, candidate)),
  );
}

/** Every file reachable from the entrypoint by following relative imports. */
function reachableFrom(entrypoint: string): Set<string> {
  const reachable = new Set<string>();
  const queue = [entrypoint];
  while (queue.length > 0) {
    const file = queue.pop()!;
    if (reachable.has(file)) continue;
    reachable.add(file);
    if (!file.endsWith(".ts") || !fs.existsSync(path.join(PACKAGE_ROOT, file)))
      continue;
    const source = fs.readFileSync(path.join(PACKAGE_ROOT, file), "utf8");
    for (const specifier of relativeSpecifiers(source)) {
      const resolved = resolveSpecifier(file, specifier);
      if (resolved) queue.push(resolved);
    }
  }
  return reachable;
}

function sourceFiles(): string[] {
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(path.join(PACKAGE_ROOT, dir), {
      withFileTypes: true,
    })) {
      const child = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(child);
      else if (entry.name.endsWith(".ts")) files.push(child);
    }
  };
  walk("src");
  return files.sort();
}

describe("source reachability from bin/factory.ts", () => {
  const reachable = reachableFrom(ENTRYPOINT);
  const unreachable = sourceFiles().filter((file) => !reachable.has(file));

  it.skipIf(process.platform === "win32")(
    "finds every source file outside the reachable set or an allowlist",
    () => {
      const unexplained = unreachable.filter((file) => !(file in ALLOWLIST));
      expect(unexplained).toEqual([]);
    },
  );

  it("keeps every allowlist entry unreachable and present", () => {
    for (const [file, reason] of Object.entries(ALLOWLIST)) {
      expect(
        reason.trim().length,
        `allowlist entry ${file} has no reason`,
      ).toBeGreaterThan(0);
      expect(
        fs.existsSync(path.join(PACKAGE_ROOT, file)),
        `allowlist entry ${file} no longer exists`,
      ).toBe(true);
      expect(
        reachable.has(file),
        `stale allowlist entry ${file} is now reachable (${reason}); remove it from the allowlist`,
      ).toBe(false);
    }
  });
});
