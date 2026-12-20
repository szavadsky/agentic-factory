import { git } from "./exec.js";
import type { BranchStatus, StatusEntry, WorktreeEntry } from "./types.js";

export type { BranchStatus, StatusEntry } from "./types.js";

/**
 * Runs `git status --porcelain -z` and parses the NUL-separated output.
 * `untracked` chooses whether every untracked file is listed (`all`, the
 * default) or a folder is collapsed (`normal`). `-z` avoids all
 * quoting/whitespace pitfalls. Rename entries arrive as `R  new\0old\0`
 * pairs.
 */
export async function porcelainStatus(
  wt: string,
  opts?: {
    env?: Record<string, string>;
    pathspec?: string;
    untracked?: "all" | "normal";
  },
): Promise<StatusEntry[]> {
  const args = [
    "status",
    "--porcelain",
    "-z",
    `--untracked-files=${opts?.untracked ?? "all"}`,
  ];
  if (opts?.pathspec) args.push("--", opts.pathspec);
  const res = await git(wt, args, {
    allowFail: true,
    env: opts?.env,
  });
  if (res.code !== 0 || !res.stdout) return [];

  const tokens = res.stdout.split("\0");
  const entries: StatusEntry[] = [];
  let i = 0;
  while (i < tokens.length) {
    const token = tokens[i];
    if (token === undefined || token === "") {
      i++;
      continue;
    }
    // Each entry starts with a 2-char status code, a space, then the path.
    const code = token.slice(0, 2);
    const entryPath = token.slice(3);
    if (code[0] === "R" || code[0] === "C") {
      // Rename/copy: next token is the source path.
      const from = tokens[i + 1] ?? "";
      entries.push({ code, path: entryPath, from });
      i += 2;
    } else {
      entries.push({ code, path: entryPath });
      i++;
    }
  }
  return entries;
}

const PATH_FIELD = { "1": 8, "2": 9, u: 10 } as const;

function v2Entry(token: string): StatusEntry | undefined {
  const kind = token[0];
  if (kind !== "1" && kind !== "2" && kind !== "u") return undefined;
  if (token[1] !== " ") return undefined;

  const fields = token.split(" ");
  const code = (fields[1] ?? "").replace(/\./g, " ");
  return { code, path: fields.slice(PATH_FIELD[kind]).join(" ") };
}

function branchOf(
  oid: string,
  name: string | undefined,
): { branch: string; head: string } {
  const initial = oid === "(initial)";
  return {
    branch:
      initial || name === "(detached)" || name === undefined ? "HEAD" : name,
    head: initial ? "HEAD" : oid,
  };
}

/** Parses `git status --porcelain=v2 -z --branch` output. */
function parseStatusV2(stdout: string): BranchStatus | undefined {
  const tokens = stdout.split("\0");
  const entries: StatusEntry[] = [];
  let oid: string | undefined;
  let name: string | undefined;

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token === undefined || token === "") continue;

    if (token.startsWith("# branch.oid ")) {
      oid = token.slice("# branch.oid ".length);
      continue;
    }
    if (token.startsWith("# branch.head ")) {
      name = token.slice("# branch.head ".length);
      continue;
    }
    if (token.startsWith("? ")) {
      entries.push({ code: "??", path: token.slice(2) });
      continue;
    }

    const entry = v2Entry(token);
    if (entry === undefined) continue;
    if (token.startsWith("2 ")) {
      entry.from = tokens[++i] ?? "";
    }
    entries.push(entry);
  }

  if (oid === undefined) return undefined;
  return { ...branchOf(oid, name), entries };
}

/**
 * One spawn replaces `rev-parse` x2 + status; untracked stays `normal`.
 */
export async function branchStatus(
  wt: string,
  opts?: { env?: Record<string, string> },
): Promise<BranchStatus | undefined> {
  const res = await git(
    wt,
    ["status", "--porcelain=v2", "-z", "--branch", "--untracked-files=normal"],
    { allowFail: true, env: opts?.env },
  );
  if (res.code !== 0) return undefined;
  return parseStatusV2(res.stdout);
}

/** Parses `git worktree list --porcelain` stdout into its entries. */
export function parseWorktreeEntries(stdout: string): WorktreeEntry[] {
  const fields = (block: string, key: string): string | undefined => {
    const prefix = `${key} `;
    const line = block
      .split("\n")
      .find((candidate) => candidate.startsWith(prefix));
    return line?.slice(prefix.length).replace(/\r$/, "");
  };
  const entries: WorktreeEntry[] = [];
  for (const block of stdout.split("\n\n")) {
    const path = fields(block, "worktree");
    if (!path) continue;
    entries.push({
      path,
      branch: fields(block, "branch"),
      detached: block.split("\n").includes("detached"),
    });
  }
  return entries;
}

/** Parses `git worktree list --porcelain` stdout into registered worktree paths. */
export function parseWorktreeList(stdout: string): string[] {
  return parseWorktreeEntries(stdout).map((entry) => entry.path);
}
