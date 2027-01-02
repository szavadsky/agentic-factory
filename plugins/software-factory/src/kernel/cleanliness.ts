/**
 * Cleanliness check for a read-write turn's committed tree against the
 * pre-turn tree recorded on its `started.yaml`. Runs once per revision and
 * never blocks a merge.
 */
import fs from "node:fs";
import path from "node:path";
import yaml from "yaml";
import type { CheckResult } from "../core/checks/types.js";
import { git } from "../core/git/exec.js";
import type { PromptLibrary } from "./prompts.js";
import { bySeq } from "./record-time.js";
import { CLEANLINESS_STEP } from "./steps.js";
export { CLEANLINESS_STEP };
import type { KernelRuntime, StepRecord, TaskFile } from "./types.js";
import { taskRepoWorktrees } from "./worktree.js";

const DEFAULT_MAX_FILE_SIZE_BYTES = 1048576; // 1 MiB
const REPO_CONFIG = path.join(".factory", "repo.yaml");

/** The cleanliness check's name in its record and checks array. */
export const CLEANLINESS_CHECK = "cleanliness";

const STANDARD_SOURCE_EXTENSIONS = new Set([
  "ts",
  "tsx",
  "js",
  "jsx",
  "mjs",
  "cjs",
  "json",
  "md",
  "markdown",
  "txt",
  "yaml",
  "yml",
  "toml",
  "sh",
  "bash",
  "html",
  "css",
  "scss",
  "svg",
  "xml",
  "sql",
  "py",
  "rs",
  "go",
  "java",
  "c",
  "cpp",
  "h",
  "hpp",
  "rb",
  "php",
]);

const DISALLOWED_ARTIFACT_EXTENSIONS = new Set([
  "bin",
  "pt",
  "pth",
  "safetensors",
  "onnx",
  "ckpt",
  "h5",
  "pkl",
  "weights",
  "tmp",
  "temp",
  "bak",
  "swp",
  "log",
  "dump",
  "tar",
  "gz",
  "zip",
  "7z",
  "rar",
  "iso",
]);

const DISALLOWED_BASENAMES = new Set([".DS_Store", "Thumbs.db"]);

function normalizeFile(file: string): string {
  return file.replace(/\\/g, "/").replace(/^\.\//, "");
}

/**
 * Reads `cleanliness.allowedFiles` from the worktree's `.factory/repo.yaml` so
 * a follow-up edit takes effect immediately without reloading launch config.
 */
function readAllowedFiles(cwd: string): {
  allowedFiles: Set<string>;
  errors: string[];
} {
  const allowedFiles = new Set<string>();
  const configPath = path.join(cwd, REPO_CONFIG);
  if (!fs.existsSync(configPath)) return { allowedFiles, errors: [] };
  let data: unknown;
  try {
    data = yaml.parse(fs.readFileSync(configPath, "utf8"));
  } catch (err) {
    return {
      allowedFiles,
      errors: [
        `Cleanliness override: ${REPO_CONFIG} is not valid YAML (${(err as Error).message.split("\n")[0]})`,
      ],
    };
  }
  const cleanliness =
    data && typeof data === "object"
      ? (data as { cleanliness?: unknown }).cleanliness
      : undefined;
  const list =
    cleanliness && typeof cleanliness === "object"
      ? (cleanliness as { allowedFiles?: unknown }).allowedFiles
      : undefined;
  if (list === undefined) return { allowedFiles, errors: [] };
  if (
    !Array.isArray(list) ||
    list.some((entry) => typeof entry !== "string" || entry.trim() === "")
  ) {
    return {
      allowedFiles,
      errors: [
        `Cleanliness override: ${REPO_CONFIG} cleanliness.allowedFiles must be a list of paths`,
      ],
    };
  }
  for (const entry of list) allowedFiles.add(normalizeFile(entry.trim()));
  return { allowedFiles, errors: [] };
}

async function baseExtensionsOf(
  cwd: string,
  startTree: string,
): Promise<Set<string>> {
  const res = await git(cwd, ["ls-tree", "-r", "--name-only", startTree], {
    allowFail: true,
  });
  if (res.code !== 0) return new Set();
  return new Set(
    res.stdout
      .split("\n")
      .filter(Boolean)
      .map((file) => path.extname(file).slice(1).toLowerCase())
      .filter(Boolean),
  );
}

function checkFileEntry(
  cwd: string,
  file: string,
  opts: {
    maxBytes: number;
    allowedExts?: ReadonlySet<string>;
    baseExtensions?: ReadonlySet<string>;
  },
): string[] {
  const fullPath = path.join(cwd, file);
  if (!fs.existsSync(fullPath)) return [];
  const lines: string[] = [];
  const size = fs.statSync(fullPath).size;
  if (size > opts.maxBytes) lines.push(`Large file: ${file} (${size} bytes)`);
  const base = path.basename(file);
  const ext = path.extname(file).slice(1).toLowerCase();
  const isDisallowedArtifact =
    DISALLOWED_BASENAMES.has(base) ||
    base.endsWith("~") ||
    (ext !== "" && DISALLOWED_ARTIFACT_EXTENSIONS.has(ext));
  if (isDisallowedArtifact) {
    lines.push(`Disallowed artifact: ${file}`);
    return lines;
  }
  if (ext === "") return lines;
  if (opts.allowedExts) {
    if (!opts.allowedExts.has(ext)) lines.push(`Disallowed extension: ${file}`);
  } else if (
    !opts.baseExtensions!.has(ext) &&
    !STANDARD_SOURCE_EXTENSIONS.has(ext)
  ) {
    lines.push(`New extension: ${file} (.${ext})`);
  }
  return lines;
}

async function checkRepoTree(
  cwd: string,
  startTree: string,
  endTree: string,
  opts: {
    maxBytes: number;
    allowedExtensions?: readonly string[];
    allowedFiles: ReadonlySet<string>;
  },
): Promise<string[]> {
  if (startTree === endTree) return [];
  const diff = await git(
    cwd,
    ["diff", "--name-only", "--diff-filter=ACMRT", startTree, endTree],
    { allowFail: true },
  );
  if (diff.code !== 0) return [];
  const files = diff.stdout
    .split("\n")
    .filter(Boolean)
    .filter((file) => !opts.allowedFiles.has(normalizeFile(file)));
  if (files.length === 0) return [];

  const baseExtensions = opts.allowedExtensions
    ? undefined
    : await baseExtensionsOf(cwd, startTree);
  const allowedExts = opts.allowedExtensions
    ? new Set(opts.allowedExtensions.map((ext) => ext.toLowerCase()))
    : undefined;
  return files.flatMap((file) =>
    checkFileEntry(cwd, file, {
      maxBytes: opts.maxBytes,
      allowedExts,
      baseExtensions,
    }),
  );
}

/**
 * Checks files changed between `startTree` (from the turn's record) and
 * `endTree` (after commit/settle) for large files, model weights/temp files,
 * and new or disallowed extensions. Supports multi-repo tree tuples.
 */
export async function runCleanlinessCheck(
  runtime: KernelRuntime,
  slug: string,
  cwd: string,
  startTree: string,
  endTree: string,
): Promise<CheckResult> {
  const config = runtime.configs.repo.cleanliness;
  const maxBytes = config?.maxFileSizeBytes ?? DEFAULT_MAX_FILE_SIZE_BYTES;
  const override = readAllowedFiles(cwd);
  for (const file of config?.allowedFiles ?? []) {
    override.allowedFiles.add(normalizeFile(file));
  }
  const startParts = startTree.split(":");
  const endParts = endTree.split(":");
  const worktrees =
    startParts.length > 1
      ? await taskRepoWorktrees(runtime, slug, cwd)
      : [{ path: cwd }];
  const outputLines = [...override.errors];
  for (const [index, entry] of worktrees.entries()) {
    const from = startParts[index];
    const to = endParts[index];
    if (!from || !to) continue;
    outputLines.push(
      ...(await checkRepoTree(entry.path, from, to, {
        maxBytes,
        allowedExtensions: config?.allowedExtensions,
        allowedFiles: override.allowedFiles,
      })),
    );
  }
  const ok = outputLines.length === 0;
  return {
    name: CLEANLINESS_CHECK,
    ok,
    summary: ok ? "pass" : "failed",
    output: outputLines.join("\n") || "Clean",
    fingerprint: CLEANLINESS_CHECK,
  };
}

/** Prompt ask and check details for a task's one cleanliness follow-up turn. */
export function cleanlinessRevisionFindings(
  records: readonly StepRecord[],
  task: Pick<TaskFile, "slug" | "revision">,
  prompts: PromptLibrary,
): string {
  const latest = records
    .filter(
      (rec) =>
        rec.slug === task.slug &&
        rec.step === CLEANLINESS_STEP &&
        (rec.revision ?? 0) === task.revision &&
        rec.ok === false,
    )
    .sort(bySeq)
    .at(-1);
  const detail = latest?.checks?.[0]?.output ?? latest?.cause?.detail ?? "";
  const ask = prompts.render("cleanliness-revision").trim();
  return detail ? `${ask}\n\n${detail}` : ask;
}
