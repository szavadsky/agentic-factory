import { afterEach, describe, expect, it } from "bun:test";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { removeFileSync, removeTreeSync } from "../../src/core/fs-retry.js";
import { FakeHarness } from "../../src/harness/fake/index.js";
import { mergeTask } from "../../src/kernel/integrate/merge-task.js";
import { droppedImplementDiff } from "../../src/kernel/integrate/preservation.js";
import type { KernelRuntime, TaskFile } from "../../src/kernel/types.js";
import { integrationHead } from "../../src/kernel/worktree.js";
import { realGitPath } from "../helpers/real-git.js";
import { writeStubExecutable } from "../helpers/stub-exe.js";
import { makeTmp } from "../helpers/tmp.js";
import { createTmpRepo, type TmpRepo } from "../helpers/tmp-repo.js";
import {
  prepareApprovedTask,
  runChecksFor,
  taskStateOf,
} from "./multirepo-landing-helpers.js";
import { cleanupFlowRepo, makeRuntime, setupFlowRepo } from "./s2-helpers.js";

let repo: TmpRepo | undefined;

afterEach(() => {
  repo?.cleanup();
  repo = undefined;
});

/** Base, a goal head, and an implement edit the goal edit fully contains. */
function subsumedHistory(): { head: string; branch: string } {
  repo = createTmpRepo();
  const lines = Array.from({ length: 12 }, (_, i) => `line ${i + 1}`);
  repo.writeFile("shared.txt", `${lines.join("\n")}\n`);
  const base = repo.commit("base");
  repo.git(["checkout", "-b", "goal"]);
  const goalLines = [...lines];
  goalLines[0] = "shared line 1";
  goalLines[11] = "goal line 12";
  repo.writeFile("shared.txt", `${goalLines.join("\n")}\n`);
  const head = repo.commit("goal");
  repo.git(["checkout", "-b", "implement", base]);
  const branchLines = [...lines];
  branchLines[0] = "shared line 1";
  repo.writeFile("shared.txt", `${branchLines.join("\n")}\n`);
  const branch = repo.commit("implement");
  return { head, branch };
}

describe("droppedImplementDiff on an implement edit the goal head subsumes", () => {
  it("flags nothing when the result is the goal tree, which already carries the edit", async () => {
    const { head, branch } = subsumedHistory();
    expect(await droppedImplementDiff(repo!.dir, head, branch, head)).toEqual(
      [],
    );
  });

  it("flags nothing in the clean merge", async () => {
    const { head, branch } = subsumedHistory();
    repo!.git(["checkout", "goal"]);
    const merged = repo!.git(["merge", "--no-edit", branch]);
    expect(merged.code).toBe(0);
    const result = repo!.git(["rev-parse", "HEAD"]).stdout.trim();
    expect(await droppedImplementDiff(repo!.dir, head, branch, result)).toEqual(
      [],
    );
    expect(repo!.readFile("shared.txt")).toContain("shared line 1");
    expect(repo!.readFile("shared.txt")).toContain("goal line 12");
  });
});

/** Base, a goal head, and an implement branch that only makes script.sh executable. */
function modeOnlyHistory(): { head: string; branch: string } {
  repo = createTmpRepo();
  repo.writeFile("script.sh", "echo base\n");
  const base = repo.commit("base");
  repo.git(["checkout", "-b", "goal"]);
  repo.writeFile("goal.txt", "goal\n");
  const head = repo.commit("goal");
  repo.git(["checkout", "-b", "implement", base]);
  repo.git(["update-index", "--chmod=+x", "script.sh"]);
  fs.chmodSync(path.join(repo.dir, "script.sh"), 0o755);
  repo.git(["commit", "-m", "implement"]);
  const branch = repo.git(["rev-parse", "HEAD"]).stdout.trim();
  return { head, branch };
}

describe("droppedImplementDiff on a mode-only implement change", () => {
  it("flags the path at the old mode and flags nothing in a clean merge", async () => {
    const { head, branch } = modeOnlyHistory();
    expect(await droppedImplementDiff(repo!.dir, head, branch, head)).toEqual([
      "script.sh",
    ]);
    repo!.git(["checkout", "goal"]);
    const merged = repo!.git(["merge", "--no-edit", branch]);
    expect(merged.code).toBe(0);
    const result = repo!.git(["rev-parse", "HEAD"]).stdout.trim();
    expect(await droppedImplementDiff(repo!.dir, head, branch, result)).toEqual(
      [],
    );
    expect(repo!.git(["ls-tree", "HEAD", "script.sh"]).stdout).toContain(
      "100755",
    );
  });
});

/** Base, a goal head and an implement branch; sameLine conflicts on line 1. */
function thirdVersionHistory(sameLine: boolean): {
  head: string;
  branch: string;
} {
  repo = createTmpRepo();
  const lines = Array.from({ length: 12 }, (_, i) => `line ${i + 1}`);
  repo.writeFile("shared.txt", `${lines.join("\n")}\n`);
  const base = repo.commit("base");
  repo.git(["checkout", "-b", "goal"]);
  const goalLines = [...lines];
  goalLines[0] = "goal line 1";
  repo.writeFile("shared.txt", `${goalLines.join("\n")}\n`);
  const head = repo.commit("goal");
  repo.git(["checkout", "-b", "implement", base]);
  const branchLines = [...lines];
  branchLines[sameLine ? 0 : 11] = sameLine
    ? "implement line 1"
    : "implement line 12";
  repo.writeFile("shared.txt", `${branchLines.join("\n")}\n`);
  const branch = repo.commit("implement");
  return { head, branch };
}

describe("droppedImplementDiff on a third-version result", () => {
  it("flags a manual third version that drops the implement line instead of the clean blend", async () => {
    const { head, branch } = thirdVersionHistory(false);
    repo!.git(["checkout", "goal"]);
    const lines = Array.from({ length: 12 }, (_, i) => `line ${i + 1}`);
    lines[0] = "goal line 1";
    lines[5] = "resolved line 6";
    repo!.writeFile("shared.txt", `${lines.join("\n")}\n`);
    const result = repo!.commit("result");
    expect(await droppedImplementDiff(repo!.dir, head, branch, result)).toEqual(
      ["shared.txt"],
    );
  });

  it("flags a manual third-version resolution that drops the implement line", async () => {
    const { head, branch } = thirdVersionHistory(true);
    repo!.git(["checkout", "goal"]);
    const lines = Array.from({ length: 12 }, (_, i) => `line ${i + 1}`);
    lines[0] = "goal line 1";
    lines[1] = "resolved line 2";
    repo!.writeFile("shared.txt", `${lines.join("\n")}\n`);
    const result = repo!.commit("result");
    expect(await droppedImplementDiff(repo!.dir, head, branch, result)).toEqual(
      ["shared.txt"],
    );
  });
});

/**
 * Goal edits script.sh contents and conflict.txt; implement only makes
 * script.sh executable and edits conflict.txt the same line as the goal,
 * so git cannot merge the sides cleanly.
 */
function modeOnlyFallbackHistory(): { head: string; branch: string } {
  repo = createTmpRepo();
  const lines = Array.from({ length: 12 }, (_, i) => `line ${i + 1}`);
  repo.writeFile("script.sh", `${lines.join("\n")}\n`);
  repo.writeFile("conflict.txt", "base conflict\n");
  const base = repo.commit("base");
  repo.git(["checkout", "-b", "goal"]);
  const goalLines = [...lines];
  goalLines[0] = "goal line 1";
  repo.writeFile("script.sh", `${goalLines.join("\n")}\n`);
  repo.writeFile("conflict.txt", "goal conflict\n");
  const head = repo.commit("goal");
  repo.git(["checkout", "-b", "implement", base]);
  repo.writeFile("conflict.txt", "implement conflict\n");
  repo.git(["add", "-A"]);
  repo.git(["update-index", "--chmod=+x", "script.sh"]);
  fs.chmodSync(path.join(repo.dir, "script.sh"), 0o755);
  repo.git(["commit", "-m", "implement"]);
  const branch = repo.git(["rev-parse", "HEAD"]).stdout.trim();
  return { head, branch };
}

describe("droppedImplementDiff on a mode-only change in a third-version result", () => {
  it("flags the mode-only path a third-version result drops at the old mode", async () => {
    const { head, branch } = modeOnlyFallbackHistory();
    repo!.git(["checkout", "goal"]);
    const lines = Array.from({ length: 12 }, (_, i) => `line ${i + 1}`);
    lines[0] = "goal line 1";
    lines[1] = "resolved line 2";
    repo!.writeFile("script.sh", `${lines.join("\n")}\n`);
    repo!.writeFile("conflict.txt", "resolved conflict\n");
    const result = repo!.commit("result");
    expect(await droppedImplementDiff(repo!.dir, head, branch, result)).toEqual(
      ["conflict.txt", "script.sh"],
    );
  });
});

/**
 * Goal and implement each add added.txt with their own content and edit
 * conflict.txt on the same line, so git cannot merge the sides cleanly.
 */
function addedThirdVersionHistory(): { head: string; branch: string } {
  repo = createTmpRepo();
  repo.writeFile("conflict.txt", "base conflict\n");
  const base = repo.commit("base");
  repo.git(["checkout", "-b", "goal"]);
  repo.writeFile("conflict.txt", "goal conflict\n");
  repo.writeFile("added.txt", "goal added\n");
  const head = repo.commit("goal");
  repo.git(["checkout", "-b", "implement", base]);
  repo.writeFile("conflict.txt", "implement conflict\n");
  repo.writeFile("added.txt", "implement added\n");
  const branch = repo.commit("implement");
  return { head, branch };
}

describe("droppedImplementDiff on a third-version path the implement branch added", () => {
  it("flags the added path landed as a third version in the fallback", async () => {
    const { head, branch } = addedThirdVersionHistory();
    repo!.git(["checkout", "goal"]);
    repo!.writeFile("conflict.txt", "implement conflict\n");
    repo!.writeFile("added.txt", "resolved added\n");
    const result = repo!.commit("result");
    expect(await droppedImplementDiff(repo!.dir, head, branch, result)).toEqual(
      ["added.txt"],
    );
  });
});

/**
 * Build a commit directly from plumbing so a tree larger than any bounded
 * capture of its listing can be created without writing files one by one.
 */
function plumbingGit(
  args: string[],
  input?: string,
  env?: Record<string, string>,
): string {
  return execFileSync("git", ["-C", repo!.dir, ...args], {
    encoding: "utf8",
    env: { ...process.env, ...env },
    input,
    maxBuffer: 64 * 1024 * 1024,
  });
}

/**
 * Commit `entries` (path -> blob sha) as `message` on top of `parent`
 * (or as a root commit when `parent` is undefined) via a temporary index.
 */
function largeCommit(
  message: string,
  parent: string | undefined,
  entries: Map<string, string>,
): string {
  const indexPath = path.join(repo!.dir, ".git", "large-tree-index");
  removeFileSync(indexPath);
  const env = {
    GIT_AUTHOR_NAME: "Merge Preservation Test",
    GIT_AUTHOR_EMAIL: "merge-preservation@example.com",
    GIT_COMMITTER_NAME: "Merge Preservation Test",
    GIT_COMMITTER_EMAIL: "merge-preservation@example.com",
    GIT_INDEX_FILE: indexPath,
  };
  const indexInfo =
    [...entries]
      .map(([filePath, blob]) => `100644 ${blob}\t${filePath}`)
      .join("\n") + "\n";
  plumbingGit(["update-index", "--index-info"], indexInfo, env);
  const tree = plumbingGit(["write-tree"], undefined, env).trim();
  const commitArgs = ["commit-tree", tree];
  if (parent !== undefined) {
    commitArgs.push("-p", parent);
  }
  commitArgs.push("-m", message);
  return plumbingGit(commitArgs, undefined, env).trim();
}

const LARGE_TREE_PREFIX =
  "plugins/software-factory/test/kernel/generated-large-tree";
const LARGE_FILE_COUNT = 16_000;
const LARGE_MIDDLE_PATH = `${LARGE_TREE_PREFIX}/file-08000-added.txt`;

/**
 * Base, a goal head and an implement branch over a tree whose listing is
 * larger than a bounded capture: the goal adds a file at the end and the
 * implement branch adds one in the middle of the sorted listing, so a
 * truncated capture would miss the implement addition entirely. Also
 * returns the complete merged result carrying both additions.
 */
function largeTreeHistory(): {
  head: string;
  branch: string;
  result: string;
} {
  repo = createTmpRepo();
  const baseBlob = plumbingGit(
    ["hash-object", "-w", "--stdin"],
    "large tree file\n",
  ).trim();
  const entries = new Map<string, string>();
  for (let i = 0; i < LARGE_FILE_COUNT; i += 1) {
    entries.set(
      `${LARGE_TREE_PREFIX}/file-${String(i).padStart(5, "0")}.txt`,
      baseBlob,
    );
  }
  const base = largeCommit("base", undefined, entries);
  const headEntries = new Map(entries);
  headEntries.set(`${LARGE_TREE_PREFIX}/goal-added.txt`, baseBlob);
  const head = largeCommit("goal", base, headEntries);
  const addedBlob = plumbingGit(
    ["hash-object", "-w", "--stdin"],
    "implement middle addition\n",
  ).trim();
  const branchEntries = new Map(entries);
  branchEntries.set(LARGE_MIDDLE_PATH, addedBlob);
  const branch = largeCommit("implement", base, branchEntries);
  const resultEntries = new Map(headEntries);
  resultEntries.set(LARGE_MIDDLE_PATH, addedBlob);
  const result = largeCommit("result", head, resultEntries);
  return { head, branch, result };
}

describe("droppedImplementDiff on a tree larger than the bounded capture", () => {
  it("catches a dropped middle addition beyond the bounded capture", async () => {
    const { head, branch } = largeTreeHistory();
    expect(await droppedImplementDiff(repo!.dir, head, branch, head)).toEqual([
      LARGE_MIDDLE_PATH,
    ]);
  });

  it("passes the same complete large tree", async () => {
    const { head, branch, result } = largeTreeHistory();
    expect(await droppedImplementDiff(repo!.dir, head, branch, result)).toEqual(
      [],
    );
  });

  it("does not clear on git errors", async () => {
    const { head, branch, result } = largeTreeHistory();
    await expect(
      droppedImplementDiff(repo!.dir, "bogus-head-rev", branch, result),
    ).rejects.toThrow();
    await expect(
      droppedImplementDiff(repo!.dir, head, branch, "bogus-result-rev"),
    ).rejects.toThrow();
  });
});

const MERGE_NOTE_PRESERVATION = "preservation evidence incomplete";

interface LandingFixture {
  repo: TmpRepo;
  runtime: KernelRuntime;
  file: TaskFile;
  worktree: string;
}

/** A single-repo approved task ready to land. */
async function approvedTaskForLanding(): Promise<LandingFixture> {
  const { repo, goal } = setupFlowRepo({
    gates: [{ id: "green", command: "true" }],
  });
  const runtime = await makeRuntime(repo, goal, {
    fake: new FakeHarness({ id: "fake" }),
  });
  const { file, ensured } = await prepareApprovedTask(
    runtime,
    [repo],
    "merge-note",
    true,
  );
  await runChecksFor(runtime, file, ensured.path);
  return { repo, runtime, file, worktree: ensured.path };
}

/**
 * Put a git shim first on PATH that fails the first `merge-base` call once.
 * `droppedImplementDiff` surfaces that failure as incomplete evidence while
 * the rest of the landing runs the real git binary.
 */
function failFirstMergeBase(): () => void {
  const shimDir = makeTmp("factory-preservation-shim-");
  const marker = path.join(shimDir, "merge-base-failed");
  const realGit = realGitPath();
  writeStubExecutable(
    shimDir,
    "git",
    [
      'import fs from "node:fs";',
      "const args = process.argv.slice(2);",
      `const marker = ${JSON.stringify(marker)};`,
      'if (args.includes("merge-base") && !fs.existsSync(marker)) {',
      '  fs.writeFileSync(marker, "failed");',
      '  process.stderr.write("simulated git failure\\n");',
      "  process.exit(128);",
      "}",
      `const child = Bun.spawn([${JSON.stringify(realGit)}, ...args], {`,
      "  windowsHide: true,",
      '  stdin: "inherit",',
      '  stdout: "inherit",',
      '  stderr: "inherit",',
      "});",
      "process.exit(await child.exited);",
    ].join("\n"),
  );
  const previousPath = process.env.PATH;
  process.env.PATH = `${shimDir}${path.delimiter}${previousPath ?? ""}`;
  return () => {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    removeTreeSync(shimDir);
  };
}

describe("merge landing with incomplete preservation evidence", () => {
  it("lands and records the preservation note on the successful merge record", async () => {
    const { repo, runtime, file } = await approvedTaskForLanding();
    const restoreGit = failFirstMergeBase();
    try {
      await mergeTask(runtime, file, 1, await taskStateOf(runtime, file.slug));
      const records = await runtime.store.listRecords();
      const merge = records.find(
        (record) =>
          record.slug === file.slug &&
          record.step === "merge" &&
          record.ok === true,
      );
      expect(merge).toBeDefined();
      expect(merge?.cause?.kind).toBe("note");
      expect(merge?.cause?.detail).toContain(MERGE_NOTE_PRESERVATION);
      expect(merge?.cause?.detail).toContain("simulated git failure");
      expect(
        records.some(
          (record) =>
            record.slug === file.slug &&
            record.step === "merge" &&
            record.ok === false,
        ),
      ).toBe(false);
    } finally {
      restoreGit();
      cleanupFlowRepo(repo);
    }
  });

  it("records the preservation note on the finish record for an empty squash", async () => {
    const { repo, runtime, file, worktree } = await approvedTaskForLanding();
    const head = await integrationHead(runtime);
    repo.git(["reset", "--hard", head], { cwd: worktree });
    const restoreGit = failFirstMergeBase();
    try {
      await mergeTask(runtime, file, 1, await taskStateOf(runtime, file.slug));
      const records = await runtime.store.listRecords();
      const finish = records.find(
        (record) =>
          record.slug === file.slug &&
          record.step === "finish" &&
          record.ok === true,
      );
      expect(finish).toBeDefined();
      expect(finish?.cause?.kind).toBe("note");
      expect(finish?.cause?.detail).toContain(MERGE_NOTE_PRESERVATION);
      expect(await integrationHead(runtime)).toBe(head);
      expect(
        records.some(
          (record) => record.slug === file.slug && record.step === "merge",
        ),
      ).toBe(false);
    } finally {
      restoreGit();
      cleanupFlowRepo(repo);
    }
  });
});
