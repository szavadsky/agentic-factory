import { describe, expect, it } from "bun:test";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { GitError } from "../../src/core/git/exec.js";
import { Repo } from "../../src/core/git/repo.js";
import { commitStep } from "../../src/kernel/flow-commit.js";
import { settleMergeTurn } from "../../src/kernel/merge-conflict.js";
import type {
  ArtifactStore,
  GoalPaths,
  KernelRuntime,
  RecordEnd,
  RecordStart,
  StepRecord,
} from "../../src/kernel/types.js";
import { headTreePair } from "../../src/kernel/worktree.js";
import { repoTaskWorktreePath } from "../../src/kernel/worktree/names.js";
import { installGitCounter } from "../helpers/git-counter.js";
import { goalPaths } from "../helpers/goal-paths.js";
import { makeTmp } from "../helpers/tmp.js";
import { createTmpRepo, type TmpRepo } from "../helpers/tmp-repo.js";

const SLUG = "batch-commit";

/** The commit step touches only the record store; its finish is the observable. */
function runtimeFor(
  repo: TmpRepo,
  paths: GoalPaths,
  repoPaths: readonly GoalPaths[],
  ends: RecordEnd[],
): KernelRuntime {
  const store = {
    startRecord: async (start: RecordStart) => {
      const meta: StepRecord = {
        ...start,
        seq: ends.length + 1,
        startedAt: new Date().toISOString(),
      };
      return {
        dir: path.join(paths.recordsDir, "unused"),
        meta,
        outcomePath: path.join(paths.recordsDir, "unused", "outcome.yaml"),
        finish: async (end: RecordEnd) => {
          ends.push(end);
          return { ...meta, ...end };
        },
      };
    },
  } as unknown as ArtifactStore;
  return {
    repo: new Repo({ mainRoot: repo.dir, worktreeRoot: paths.worktreeRoot }),
    paths,
    repoPaths,
    store,
    // The commit excludes the gates' scratch dirs; this fixture declares none.
    configs: { repo: { gates: [] } },
  } as unknown as KernelRuntime;
}

function runCommitStep(
  runtime: KernelRuntime,
  repo: TmpRepo,
): Promise<RecordEnd> {
  return commitStep(
    runtime,
    { iteration: 1, slug: SLUG, round: 2 },
    repo.dir,
    `factory: ${SLUG} implement r2`,
  );
}

/** The `rev-parse` calls a step made that resolve a commit tree. */
function treeReads(logPath: string): string[] {
  return fs
    .readFileSync(logPath, "utf8")
    .split(/\r?\n/)
    .flatMap((line) => {
      const args = line.trim().split(/\s+/).filter(Boolean);
      const at = args.indexOf("rev-parse");
      if (at === -1) return [];
      const command = args.slice(at).join(" ");
      return command.includes("^{tree}") ? [command] : [];
    });
}

describe("commitStep recorded head and tree", () => {
  it("records the committed sha and its tree for one repo", async () => {
    const repo = createTmpRepo();
    const tmp = makeTmp("factory-flow-commit-");
    const paths = goalPaths(repo.dir, tmp);
    const ends: RecordEnd[] = [];
    const runtime = runtimeFor(repo, paths, [paths], ends);
    repo.writeFile("task.txt", "v1\n");

    const end = await runCommitStep(runtime, repo);

    expect(end.commit).toBe(repo.git(["rev-parse", "HEAD"]).stdout);
    expect(end.tree).toBe(repo.git(["rev-parse", "HEAD^{tree}"]).stdout);
    expect(end.edits).toEqual({ files: 1, added: 1, removed: 0 });
    expect(ends).toHaveLength(1);
    expect(ends[0]).toMatchObject({
      commit: end.commit,
      tree: end.tree,
      ok: true,
    });
  });

  it("records HEAD unchanged when there is nothing to commit", async () => {
    const repo = createTmpRepo();
    const tmp = makeTmp("factory-flow-commit-");
    const paths = goalPaths(repo.dir, tmp);
    const ends: RecordEnd[] = [];
    const runtime = runtimeFor(repo, paths, [paths], ends);
    const head = repo.git(["rev-parse", "HEAD"]).stdout;
    const tree = repo.git(["rev-parse", "HEAD^{tree}"]).stdout;

    const end = await runCommitStep(runtime, repo);

    expect(end.commit).toBe(head);
    expect(end.tree).toBe(tree);
    expect(end.edits).toEqual({ files: 0, added: 0, removed: 0 });
    expect(repo.git(["rev-parse", "HEAD"]).stdout).toBe(head);
  });

  it("keeps the rev-parse HEAD error text on an unborn branch", async () => {
    const tmp = makeTmp("factory-flow-commit-unborn-");
    const dir = path.join(tmp, "empty");
    fs.mkdirSync(dir, { recursive: true });
    execFileSync("git", ["init", "-b", "main"], { cwd: dir, env: process.env });
    const paths = goalPaths(dir, tmp);
    const ends: RecordEnd[] = [];
    const repo = { dir } as TmpRepo;
    const runtime = runtimeFor(repo, paths, [paths], ends);

    const error: unknown = await runCommitStep(runtime, repo).catch(
      (err: unknown) => err,
    );

    expect(error).toBeInstanceOf(GitError);
    expect((error as GitError).command).toBe("rev-parse HEAD");
    expect(ends).toEqual([]);
  });

  it("keeps the per-repo tree tuple for a multi-repo step", async () => {
    const repo = createTmpRepo();
    const sibling = createTmpRepo();
    const tmp = makeTmp("factory-flow-commit-multi-");
    const paths = goalPaths(repo.dir, tmp);
    const siblingPaths = goalPaths(sibling.dir, tmp);
    const ends: RecordEnd[] = [];
    const runtime = runtimeFor(repo, paths, [paths, siblingPaths], ends);
    const siblingWorktree = repoTaskWorktreePath(runtime, SLUG, siblingPaths);
    const worktree = createTmpRepo({ dir: siblingWorktree });
    repo.writeFile("task.txt", "v1\n");

    const end = await runCommitStep(runtime, repo);

    const ownTree = repo.git(["rev-parse", "HEAD^{tree}"]).stdout;
    const siblingTree = worktree.git(["rev-parse", "HEAD^{tree}"]).stdout;
    expect(end.commit).toBe(repo.git(["rev-parse", "HEAD"]).stdout);
    expect(end.tree).toBe(`${ownTree}:${siblingTree}`);
  });
});

describe("commitStep single-repo head and tree spawns", () => {
  it("reads only the committed tree after a commit", async () => {
    const repo = createTmpRepo();
    const tmp = makeTmp("factory-flow-commit-spawns-");
    const paths = goalPaths(repo.dir, tmp);
    const ends: RecordEnd[] = [];
    const runtime = runtimeFor(repo, paths, [paths], ends);
    repo.writeFile("task.txt", "v1\n");

    const counter = installGitCounter();
    try {
      const end = await runCommitStep(runtime, repo);
      const reads = treeReads(counter.logPath);

      expect(reads).toEqual([`rev-parse ${end.commit}^{tree}`]);
    } finally {
      counter.restore();
    }
  }, 90_000);

  it("reads HEAD and its tree when there is no commit", async () => {
    const repo = createTmpRepo();
    const tmp = makeTmp("factory-flow-commit-spawns-");
    const paths = goalPaths(repo.dir, tmp);
    const ends: RecordEnd[] = [];
    const runtime = runtimeFor(repo, paths, [paths], ends);

    const counter = installGitCounter();
    try {
      await runCommitStep(runtime, repo);
      const reads = treeReads(counter.logPath);

      expect(reads).toEqual(["rev-parse HEAD HEAD^{tree}"]);
    } finally {
      counter.restore();
    }
  }, 90_000);
});

describe("headTreePair", () => {
  it("returns the known head and its tree instead of re-resolving HEAD", async () => {
    const repo = createTmpRepo();
    const first = repo.git(["rev-parse", "HEAD"]).stdout;
    repo.writeFile("next.txt", "v2\n");
    repo.commit("second");

    const pair = await headTreePair(repo.dir, first);

    expect(pair).toEqual({
      head: first,
      tree: repo.git(["rev-parse", `${first}^{tree}`]).stdout,
    });
  });

  it("falls back to HEAD's sha and tree on an unresolvable known head", async () => {
    const repo = createTmpRepo();

    const pair = await headTreePair(repo.dir, "0".repeat(40));

    expect(pair).toEqual({
      head: repo.git(["rev-parse", "HEAD"]).stdout,
      tree: repo.git(["rev-parse", "HEAD^{tree}"]).stdout,
    });
  });
});

function twoRepoFixture() {
  const repo = createTmpRepo();
  const sibling = createTmpRepo();
  const tmp = makeTmp("factory-flow-commit-both-");
  const paths = goalPaths(repo.dir, tmp);
  const siblingPaths = goalPaths(sibling.dir, tmp);
  const ends: RecordEnd[] = [];
  const runtime = runtimeFor(repo, paths, [paths, siblingPaths], ends);
  const worktree = createTmpRepo({
    dir: repoTaskWorktreePath(runtime, SLUG, siblingPaths),
  });
  return { repo, worktree, runtime, ends };
}

const head = (repo: TmpRepo) => repo.git(["rev-parse", "HEAD"]).stdout;
const commitCount = (repo: TmpRepo) =>
  Number(repo.git(["rev-list", "--count", "HEAD"]).stdout);

describe("commitStep with sibling repos", () => {
  it("commits each repo, sums their edits and records both new heads", async () => {
    const { repo, worktree, runtime } = twoRepoFixture();
    const before = [commitCount(repo), commitCount(worktree)];
    repo.writeFile("a.txt", "a\n");
    worktree.writeFile("b.txt", "b1\nb2\n");

    const end = await runCommitStep(runtime, repo);

    expect([commitCount(repo), commitCount(worktree)]).toEqual([
      before[0]! + 1,
      before[1]! + 1,
    ]);
    expect(end.edits).toEqual({ files: 2, added: 3, removed: 0 });
    expect(end.tree).toBe(
      `${repo.git(["rev-parse", "HEAD^{tree}"]).stdout}:${worktree.git(["rev-parse", "HEAD^{tree}"]).stdout}`,
    );
  });

  it("commits nothing in an unchanged repo but still sums the other's edits", async () => {
    const { repo, worktree, runtime } = twoRepoFixture();
    const siblingHead = head(worktree);
    worktree.writeFile("b.txt", "b\n");
    const primaryHead = head(repo);

    const end = await runCommitStep(runtime, repo);

    expect(head(repo)).toBe(primaryHead);
    expect(head(worktree)).not.toBe(siblingHead);
    expect(end.edits).toEqual({ files: 1, added: 1, removed: 0 });
  });

  it("commits a staged sibling merge once under the step message", async () => {
    const { repo, worktree, runtime } = twoRepoFixture();
    worktree.git(["checkout", "-q", "-b", "other"]);
    worktree.writeFile("o.txt", "o\n");
    worktree.commit("other side");
    worktree.git(["checkout", "-q", "main"]);
    worktree.writeFile("m.txt", "m\n");
    worktree.commit("main side");
    worktree.git(["merge", "--no-commit", "--no-ff", "other"]);
    const before = commitCount(worktree);

    await runCommitStep(runtime, repo);

    expect(commitCount(worktree)).toBe(before + 2);
    expect(worktree.git(["log", "-1", "--format=%s"]).stdout).toBe(
      `factory: ${SLUG} implement r2`,
    );
    expect(worktree.git(["status", "--porcelain"]).stdout).toBe("");
  });

  it("names the repo a failed commit missed and still commits the others", async () => {
    const { repo, worktree, runtime } = twoRepoFixture();
    fs.writeFileSync(path.join(worktree.dir, ".git", "index.lock"), "");
    repo.writeFile("a.txt", "a\n");
    worktree.writeFile("b.txt", "b\n");
    const siblingHead = head(worktree);
    const primaryCommits = commitCount(repo);

    const end = await runCommitStep(runtime, repo);

    const detail = (end as { cause?: { detail?: string } }).cause?.detail;
    expect(end.ok).toBe(false);
    expect(detail).toContain(path.basename(worktree.dir));
    expect(detail).toContain("index.lock");
    expect(head(worktree)).toBe(siblingHead);
    expect(commitCount(repo)).toBe(primaryCommits + 1);
  });
});

describe("settleMergeTurn with sibling repos", () => {
  it("commits every repo worktree", async () => {
    const { repo, worktree, runtime } = twoRepoFixture();
    const before = [commitCount(repo), commitCount(worktree)];
    repo.writeFile("a.txt", "a\n");
    worktree.writeFile("b.txt", "b\n");

    const end = await settleMergeTurn(
      runtime,
      { iteration: 1, slug: SLUG, round: 1 },
      repo.dir,
      `factory: ${SLUG} merge integration head`,
    );

    expect([commitCount(repo), commitCount(worktree)]).toEqual([
      before[0]! + 1,
      before[1]! + 1,
    ]);
    expect(end.edits).toEqual({ files: 2, added: 2, removed: 0 });
  });

  it("commits nothing while a sibling still carries conflict markers", async () => {
    const { repo, worktree, runtime } = twoRepoFixture();
    repo.writeFile("a.txt", "a\n");
    worktree.git(["checkout", "-q", "-b", "other"]);
    worktree.writeFile("c.txt", "x\n");
    worktree.commit("other side");
    worktree.git(["checkout", "-q", "main"]);
    worktree.writeFile("c.txt", "y\n");
    worktree.commit("main side");
    worktree.git(["merge", "other"], { allowFail: true });
    const primaryHead = head(repo);

    const end = await settleMergeTurn(
      runtime,
      { iteration: 1, slug: SLUG, round: 1 },
      repo.dir,
      "m",
    );

    expect(end).toEqual({});
    expect(head(repo)).toBe(primaryHead);
  });
});
