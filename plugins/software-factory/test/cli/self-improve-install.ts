import { expect } from "bun:test";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { hostOs } from "../../src/core/os/index.js";
import { treeFile } from "../../scripts/tree-file.js";

/**
 * The plugin is a tree file, not a package file: the gate exports the package
 * alone and names the tree in FACTORY_TREE_ROOT, which is where the plugin sits.
 */
function pluginDir(): string {
  const dir = treeFile("plugins/self-improve");
  if (dir === undefined) throw new Error("tree carries no self-improve plugin");
  return dir;
}

const PLUGIN_DIR = pluginDir();

/** The install fences are POSIX shell, so a Windows path joins them with `/`. */
function shellPath(p: string): string {
  return p.split(path.sep).join("/");
}

/** A fence's non-empty body lines, as the install test executes them. */
export function fence(text: string, tag: string): string[] {
  const block = new RegExp("```" + tag + "\\n([\\s\\S]*?)\\n```").exec(text);
  if (!block) throw new Error(`skill has no ${tag} fence`);
  return block[1]!
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("#"));
}

/** Runs install lines with a plugin dir against a repo, failing the test on stderr or status. */
export function runInstallLines(
  pluginDir: string,
  repoDir: string,
  lines: readonly string[],
): void {
  for (const line of lines) {
    const shell = hostOs().shell(line);
    const result = spawnSync(shell.executable, shell.args, {
      windowsHide: true,
      cwd: pluginDir,
      env: {
        ...process.env,
        ...shell.env,
        PLUGIN: shellPath(pluginDir),
        REPO: shellPath(repoDir),
      },
      encoding: "utf8",
    });
    expect(`${line}: ${result.stderr}`).toBe(`${line}: `);
    expect(result.status).toBe(0);
  }
}

/** Installs the shipped overlay/prompts without reading the shipped manifest or skill. */
export function installPlugin(repoDir: string): void {
  runInstallLines(PLUGIN_DIR, repoDir, [
    'mkdir -p "$REPO/.factory/prompts/top/initial"',
    'cp "$PLUGIN/config/process.yaml" "$REPO/.factory/process.yaml"',
    'cp "$PLUGIN/prompts/top/initial/assess-run.md" "$REPO/.factory/prompts/top/initial/assess-run.md"',
    'cp "$PLUGIN/prompts/top/initial/status-review.md" "$REPO/.factory/prompts/top/initial/status-review.md"',
    'cp "$PLUGIN/prompts/top/initial/codebase-review.md" "$REPO/.factory/prompts/top/initial/codebase-review.md"',
    'mkdir -p "$REPO/.factory/prompts/include"',
    'cp -r "$PLUGIN/prompts/include/." "$REPO/.factory/prompts/include/"',
  ]);
}
