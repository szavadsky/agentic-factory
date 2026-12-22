#!/usr/bin/env bun
/**
 * The doc-link gate: every relative Markdown link and image in the shipped
 * documentation resolves inside the tree, every image is a local file, and the
 * root README and the pitch (with its SVG) are present. The root surfaces are
 * `README.md`, `CONTRIBUTING.md`, `docs/` (including `docs/intent/`) and
 * `INTENT.md`; each plugin contributes its README, `skills/` and `docs/`.
 *
 * The lint gate runs directly in the dirty worktree, walking up from the
 * package to the repository root; a package-only export (gates.sh) names the
 * checkout holding the root docs in `FACTORY_TREE_ROOT`.
 */
import fs from "node:fs";
import path from "node:path";
import { walkFiles } from "../src/core/files.js";
import { hostOs } from "../src/core/os/index.js";

const TREE_SURFACES = [
  "README.md",
  "CONTRIBUTING.md",
  "docs",
  "INTENT.md",
] as const;
const PLUGIN_SURFACES = ["README.md", "skills", "docs"] as const;
const REQUIRED_TREE_DOCS = [
  "README.md",
  "docs/pitch.md",
  "docs/actors.svg",
] as const;
const LINK = /!?\[[^\]]*\]\(\s*([^\s)]+)(?:\s+[^)]*)?\)/g;

/** One red link: the file, the target as written, and why it is red. */
export interface DocLinkProblem {
  file: string;
  link: string;
  reason: string;
}

/** Every `.md` file under one surface, or the surface itself when it is one. */
function markdownAt(base: string, surface: string): string[] {
  const full = path.join(base, surface);
  if (!fs.existsSync(full)) return [];
  return fs.statSync(full).isDirectory()
    ? walkFiles(full, (file) => file.endsWith(".md"))
    : full.endsWith(".md")
      ? [full]
      : [];
}

/** The plugin directories under a repository tree. */
function pluginRoots(treeRoot: string): string[] {
  const dir = path.join(treeRoot, "plugins");
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => path.join(dir, entry.name))
    .sort();
}

/** Removes fenced blocks and inline code so an example is not a live link. */
function prose(text: string): string {
  return text
    .replace(/^(`{3,}|~{3,})[^\n]*\n[\s\S]*?^\1[^\n]*$/gm, "")
    .replace(/`[^`\n]*`/g, "");
}

/** A link target by kind; a fragment-only link has none. */
function targetOf(
  raw: string,
): { kind: "external" } | { kind: "relative"; path: string } | undefined {
  const first = raw.trim().split(/\s+/)[0] ?? "";
  if (first === "") return undefined;
  if (/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(first)) return { kind: "external" };
  if (first.startsWith("#")) return undefined;
  const [pathname] = first.split(/[?#]/);
  if (!pathname) return undefined;
  try {
    return { kind: "relative", path: decodeURIComponent(pathname) };
  } catch {
    return { kind: "relative", path: pathname };
  }
}

/** True when `target` is `root` or inside it. */
function within(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/** Every bad link in one file. */
function fileProblems(file: string, treeRoot: string): DocLinkProblem[] {
  const problems: DocLinkProblem[] = [];
  const text = prose(fs.readFileSync(file, "utf8"));
  for (const match of text.matchAll(LINK)) {
    const raw = match[1];
    if (raw === undefined) continue;
    const image = match[0].startsWith("!");
    const target = targetOf(raw);
    if (target === undefined) continue;
    if (target.kind === "external") {
      if (image) {
        problems.push({ file, link: raw, reason: "image target is not local" });
      }
      continue;
    }
    const resolved = target.path.startsWith("/")
      ? path.join(treeRoot, target.path)
      : path.resolve(path.dirname(file), target.path);
    if (!within(treeRoot, resolved)) {
      problems.push({ file, link: raw, reason: "target is outside the tree" });
    } else if (!fs.existsSync(resolved)) {
      problems.push({ file, link: raw, reason: "missing target" });
    }
  }
  return problems;
}

/** Every doc-link problem under a repository tree and its plugin package. */
export function docLinkProblems(
  treeRoot: string,
  packageRoot: string,
): DocLinkProblem[] {
  const files = new Set<string>();
  for (const surface of TREE_SURFACES) {
    for (const file of markdownAt(treeRoot, surface)) files.add(file);
  }
  const plugins = pluginRoots(treeRoot);
  for (const root of plugins.length > 0 ? plugins : [packageRoot]) {
    for (const surface of PLUGIN_SURFACES) {
      for (const file of markdownAt(root, surface)) files.add(file);
    }
  }
  const problems: DocLinkProblem[] = [];
  if (plugins.length > 0) {
    for (const required of REQUIRED_TREE_DOCS) {
      if (!fs.existsSync(path.join(treeRoot, required))) {
        problems.push({
          file: path.join(treeRoot, required),
          link: required,
          reason: "required doc is missing",
        });
      }
    }
  }
  for (const file of [...files].sort()) {
    problems.push(...fileProblems(file, treeRoot));
  }
  return problems;
}

/** The repository root around a package, or the package in a bare export. */
function treeRootFor(packageRoot: string): string {
  const configured = process.env.FACTORY_TREE_ROOT;
  if (configured) return path.resolve(configured);
  for (let dir = packageRoot; ; ) {
    if (
      fs.existsSync(path.join(dir, "plugins")) &&
      fs.existsSync(path.join(dir, "docs/pitch.md"))
    ) {
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) return packageRoot;
    dir = parent;
  }
}

/** The lint gate's entry: human-readable problems for the tree and package. */
export function checkDocLinks(
  packageRoot: string,
  treeRoot = treeRootFor(packageRoot),
): string[] {
  return docLinkProblems(treeRoot, packageRoot).map(
    (problem) =>
      `doc links: ${hostOs().repoPath(path.relative(treeRoot, problem.file))}: ${problem.link} (${problem.reason})`,
  );
}

if (import.meta.main) {
  const packageRoot = path.resolve(
    process.argv[2] ?? path.join(import.meta.dir, ".."),
  );
  const problems = checkDocLinks(packageRoot);
  for (const problem of problems) console.error(problem);
  if (problems.length > 0) process.exit(1);
}
