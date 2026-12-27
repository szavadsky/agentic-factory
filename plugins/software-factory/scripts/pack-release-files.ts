/**
 * Stages the shipped files of a release and verifies the staged tree: every
 * relative Markdown link resolves inside the plugin and shipped skill, prompt
 * and config text names no repository-root-only path.
 */

import fs from "node:fs";
import path from "node:path";

/** The operator skills a released plugin ships. */
const SHIPPED_SKILLS = ["run-factory", "prepare-goal"] as const;

/** The config files the runtime reads from disk; the rest are lint and test inputs. */
const RUNTIME_CONFIG = [
  "process.yaml",
  "cicd-repair-task.md",
  "prompt-budgets.json",
  "prompt-artifact-vars.json",
  "prompt-literal-names.json",
] as const;

const MARKDOWN_LINK = /!?\[[^\]]*\]\(([^)\s]+)(?:\s+["'][^"']*["'])?\)/g;
const EXTERNAL_TARGET = /^[a-z][a-z0-9+.-]*:/i;

interface RepoRootRule {
  label: string;
  pattern: RegExp;
}

const REPO_ROOT_RULES: readonly RepoRootRule[] = [
  {
    label: "../ escaping the plugin",
    pattern: /(?:^|[\s`"'(=])(?:\.\.\/){2,}[^\s`"')]*/,
  },
  {
    label: "repo-root plugin path",
    pattern: /(?<![\w/])plugins\/software-factory(?![\w-])[^\s`"')]*/,
  },
  {
    label: "repo-root bootstrap path",
    pattern: /(?<![\w/])bootstrap\/(?!assignments\/)[^\s`"')]*/,
  },
  {
    label: "repo-root INTENT.md",
    pattern: /(?<![\w/$.])INTENT\.md(?![\w.-])/,
  },
];

function relativePosix(root: string, file: string): string {
  return path.relative(root, file).split(path.sep).join("/");
}

function collectFiles(root: string, relDir = ""): string[] {
  const dir = relDir === "" ? root : path.join(root, relDir);
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = relDir === "" ? entry.name : `${relDir}/${entry.name}`;
    if (entry.isDirectory()) out.push(...collectFiles(root, rel));
    else if (entry.isFile()) out.push(rel);
  }
  return out.sort();
}

function copyFileAt(source: string, dest: string): void {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(source, dest);
}

function copyTree(fromDir: string, toDir: string): void {
  for (const entry of fs.readdirSync(fromDir, { withFileTypes: true })) {
    const from = path.join(fromDir, entry.name);
    const to = path.join(toDir, entry.name);
    if (entry.isDirectory()) copyTree(from, to);
    else if (entry.isFile()) copyFileAt(from, to);
  }
}

function decodeLinkTarget(raw: string): string {
  const target = raw.trim().replace(/^<|>$/g, "");
  try {
    return decodeURIComponent(target);
  } catch {
    return target;
  }
}

/** Relative link targets in a Markdown file, anchors and external URLs dropped. */
function markdownTargets(text: string): string[] {
  const targets: string[] = [];
  for (const match of text.matchAll(MARKDOWN_LINK)) {
    const raw = match[1];
    if (raw === undefined) continue;
    const target = decodeLinkTarget(raw);
    if (target === "" || target.startsWith("#")) continue;
    if (EXTERNAL_TARGET.test(target)) continue;
    targets.push(target);
  }
  return targets;
}

function linkPathPart(target: string): string {
  return target.split("#")[0] ?? "";
}

/** `docs/...` files linked from the shipped README or skills, transitively. */
function shippedDocFiles(pluginDir: string): string[] {
  const seeds = [
    path.join(pluginDir, "README.md"),
    ...SHIPPED_SKILLS.flatMap((skill) => {
      const dir = path.join(pluginDir, "skills", skill);
      return collectFiles(dir)
        .filter((rel) => rel.endsWith(".md"))
        .map((rel) => path.join(dir, rel));
    }),
  ];
  const docs = new Set<string>();
  const queue = [...seeds];
  while (queue.length > 0) {
    const file = queue.pop();
    if (file === undefined || !fs.existsSync(file)) continue;
    for (const target of markdownTargets(fs.readFileSync(file, "utf8"))) {
      const pathPart = linkPathPart(target);
      if (pathPart === "") continue;
      const resolved = path.resolve(path.dirname(file), pathPart);
      const rel = relativePosix(pluginDir, resolved);
      if (!rel.startsWith("docs/") || docs.has(rel)) continue;
      if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) continue;
      docs.add(rel);
      queue.push(resolved);
    }
  }
  return [...docs].sort();
}

export interface ReleaseStageInput {
  pluginDir: string;
  stageDir: string;
}

/** Copies the shipped files into an already-created stage directory. */
export function stageRelease(input: ReleaseStageInput): void {
  const { pluginDir, stageDir } = input;
  const copy = (rel: string, source?: string) =>
    copyFileAt(source ?? path.join(pluginDir, rel), path.join(stageDir, rel));
  copy(".claude-plugin/plugin.json");
  copy("README.md");
  copy("LICENSE");
  for (const file of RUNTIME_CONFIG) copy(`config/${file}`);
  copyTree(
    path.join(pluginDir, "config", "harness"),
    path.join(stageDir, "config", "harness"),
  );
  for (const skill of SHIPPED_SKILLS) {
    copyTree(
      path.join(pluginDir, "skills", skill),
      path.join(stageDir, "skills", skill),
    );
  }
  copyTree(path.join(pluginDir, "prompts"), path.join(stageDir, "prompts"));
  copyTree(path.join(pluginDir, "vendor"), path.join(stageDir, "vendor"));
  for (const rel of shippedDocFiles(pluginDir)) copy(rel);
}

function escapesRoot(stageDir: string, resolved: string): boolean {
  const rel = path.relative(stageDir, resolved);
  return rel.startsWith("..") || path.isAbsolute(rel);
}

/** One problem per dangling or escaping relative Markdown link in the tree. */
function markdownLinkProblems(stageDir: string): string[] {
  const problems: string[] = [];
  const files = collectFiles(stageDir).filter((rel) => rel.endsWith(".md"));
  for (const rel of files) {
    const abs = path.join(stageDir, rel);
    for (const target of markdownTargets(fs.readFileSync(abs, "utf8"))) {
      const pathPart = linkPathPart(target);
      if (pathPart === "") continue;
      const resolved = path.resolve(path.dirname(abs), pathPart);
      if (escapesRoot(stageDir, resolved)) {
        problems.push(`${rel}: link "${target}" escapes the packed plugin`);
      } else if (!fs.existsSync(resolved)) {
        problems.push(
          `${rel}: link "${target}" targets missing ${relativePosix(stageDir, resolved)}`,
        );
      }
    }
  }
  return problems.sort();
}

function scanRepoRootRefs(rel: string, text: string, out: string[]): void {
  const lines = text.split(/\r?\n/);
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index] ?? "";
    const rule = REPO_ROOT_RULES.find((candidate) =>
      candidate.pattern.test(line),
    );
    if (rule === undefined) continue;
    const snippet = line.trim().slice(0, 160);
    out.push(`${rel}:${index + 1}: ${rule.label}: ${snippet}`);
  }
}

/** Repo-root-only references inside the shipped skills, prompts and config. */
export function repoTargetProblems(stageDir: string): string[] {
  const problems: string[] = [];
  for (const dirName of ["skills", "prompts", "config"]) {
    const dir = path.join(stageDir, dirName);
    if (!fs.existsSync(dir)) continue;
    for (const rel of collectFiles(dir)) {
      if (!/\.(?:md|ya?ml|txt)$/i.test(rel)) continue;
      const abs = path.join(dir, rel);
      scanRepoRootRefs(
        `${dirName}/${rel}`,
        fs.readFileSync(abs, "utf8"),
        problems,
      );
    }
  }
  return problems.sort();
}

/** Every verification problem for a staged release tree. */
export function verifyStage(stageDir: string): string[] {
  return [...markdownLinkProblems(stageDir), ...repoTargetProblems(stageDir)];
}
