import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { commitAll, isAncestor } from "../../src/core/git/commit.js";
import { git } from "../../src/core/git/exec.js";
import { PrivateArtifactError } from "../../src/core/git/private-artifacts.js";
import { Repo } from "../../src/core/git/repo.js";
import { installLspConfig } from "../../src/harness/omp/lsp.js";
import { gateScratchDirs } from "../../src/kernel/gate-command.js";
import { installGitCounter } from "../helpers/git-counter.js";
import { makeTmp } from "../helpers/tmp.js";
import { createTmpRepo, type TmpRepo } from "../helpers/tmp-repo.js";

const SEEDED_TRANSCRIPT = "docs/leak/transcript.jsonl";

const PRIVATE_SEEDS = [
  "sessions/launch/raw.jsonl",
  "logs/kernel.log",
  "raw/prompt.txt",
  "iterations/1/transcript.jsonl",
  "iterations/1/stream.ndjson",
  "demo/.gate-identity-ledger.json.tmp.1091558.1797889882416.3313017a0e9d",
] as const;

describe("Git commit and revision inspection (§7)", () => {
  let tmpRepo: TmpRepo;
  let wtRoot: string;
  let repo: Repo;

  beforeEach(() => {
    tmpRepo = createTmpRepo();
    wtRoot = makeTmp("factory-wt-commit-");
    repo = new Repo({
      mainRoot: tmpRepo.dir,
      worktreeRoot: wtRoot,
      identity: { name: "Commit Tester", email: "tester@factory.local" },
    });
  });

  afterEach(() => {
    tmpRepo.cleanup();
    if (fs.existsSync(wtRoot)) {
      fs.rmSync(wtRoot, { recursive: true, force: true });
    }
  });

  it("commitAll returns sha on changes and null on no changes", async () => {
    await commitAllShaAndEmptyCommit(tmpRepo, repo);
  });

  it("never commits the harness LSP config installed into the worktree", async () => {
    await neverCommitsLspConfig(tmpRepo, wtRoot, repo);
  });

  it("isAncestor distinguishes older from newer commits", async () => {
    await isAncestorOrdering(tmpRepo, repo);
  });

  it("refuses a seeded transcript outside the store", async () => {
    await refusesSeededTranscript(tmpRepo, repo);
  });

  it("refuses sessions, logs and raw agent I/O wherever they are seeded", async () => {
    await refusesEveryPrivateKind(tmpRepo, repo);
  });

  it("still commits the deletion of a private file already in history", async () => {
    await deletesAPrivateFileAlreadyInHistory(tmpRepo, repo);
  });

  it("does not refuse a pathspec commit with an unstaged transcript", async () => {
    await commitsGivenPathsOnly(tmpRepo, repo);
  });

  it("commits a rename out of a private path", async () => {
    await commitsRenameOutOfPrivateName(tmpRepo, repo);
  });

  it("refuses a rename into a private path", async () => {
    await refusesRenameIntoPrivateName(tmpRepo, repo);
  });

  it("commits a copy into a public path", async () => {
    await commitsCopyIntoPublicName(tmpRepo, repo);
  });

  it("refuses a copy into a private path", async () => {
    await refusesCopyIntoPrivateName(tmpRepo, repo);
  });

  it("commits a deleted-only index", async () => {
    await commitsDeletedOnlyIndex(tmpRepo, repo);
  });

  it("leaves gate scratch out of the commit", async () => {
    await leavesGateScratchUnstaged(tmpRepo, repo);
  });
});

async function commitAllShaAndEmptyCommit(
  tmpRepo: TmpRepo,
  repo: Repo,
): Promise<void> {
  const filePath = path.join(tmpRepo.dir, "hello.txt");
  fs.writeFileSync(filePath, "Hello World\n", "utf8");

  const sha1 = await commitAll(repo, tmpRepo.dir, "feat: add hello");
  expect(sha1).toBeString();
  expect(sha1?.length).toBe(40);

  // No changes to commit -> returns null
  const sha2 = await commitAll(repo, tmpRepo.dir, "empty commit");
  expect(sha2).toBeNull();

  // allowEmpty creates commit even with no changes
  const shaEmpty = await commitAll(repo, tmpRepo.dir, "chore: empty commit", {
    allowEmpty: true,
  });
  expect(shaEmpty).toBeString();
  expect(shaEmpty).not.toBe(sha1);
}

async function neverCommitsLspConfig(
  tmpRepo: TmpRepo,
  wtRoot: string,
  repo: Repo,
): Promise<void> {
  const source = path.join(wtRoot, "canonical-lsp.json");
  fs.writeFileSync(source, '{"servers":{}}\n', "utf8");
  await installLspConfig(tmpRepo.dir, source);
  fs.writeFileSync(path.join(tmpRepo.dir, "task.txt"), "work\n", "utf8");

  const sha = await commitAll(repo, tmpRepo.dir, "factory: task");
  expect(sha).toBeString();
  const committed = (
    await git(tmpRepo.dir, ["show", "--name-only", "--format=", sha!])
  ).stdout;
  expect(committed).toContain("task.txt");
  expect(committed).not.toContain(".lsp.json");
  // Still on disk for the harness, ignored by git: status stays clean so
  // containment and the merge queue's clean do not see it.
  expect(fs.existsSync(path.join(tmpRepo.dir, ".omp", ".lsp.json"))).toBe(true);
  expect((await git(tmpRepo.dir, ["status", "--porcelain"])).stdout).toBe("");
}

async function isAncestorOrdering(tmpRepo: TmpRepo, repo: Repo): Promise<void> {
  const head1 = (await git(tmpRepo.dir, ["rev-parse", "HEAD"])).stdout.trim();
  expect(head1.length).toBe(40);

  fs.writeFileSync(
    path.join(tmpRepo.dir, "ancestor-test.txt"),
    "data\n",
    "utf8",
  );
  const sha2 = (await commitAll(repo, tmpRepo.dir, "feat: next commit"))!;

  expect(await isAncestor(tmpRepo.dir, head1, sha2)).toBe(true);
  expect(await isAncestor(tmpRepo.dir, sha2, head1)).toBe(false);
}

/** A transcript seeded in the worktree never lands, and the real work still can. */
async function refusesSeededTranscript(
  tmpRepo: TmpRepo,
  repo: Repo,
): Promise<void> {
  const head = (await git(tmpRepo.dir, ["rev-parse", "HEAD"])).stdout.trim();
  tmpRepo.writeFile(SEEDED_TRANSCRIPT, '{"type":"session"}\n');
  tmpRepo.writeFile("task.txt", "work\n");

  const refusal = await commitAll(repo, tmpRepo.dir, "factory: task").then(
    () => undefined,
    (err: unknown) => err,
  );
  expect(refusal).toBeInstanceOf(PrivateArtifactError);
  expect((refusal as Error).message).toContain(SEEDED_TRANSCRIPT);

  // No commit landed, so the transcript never reached history.
  expect((await git(tmpRepo.dir, ["rev-parse", "HEAD"])).stdout.trim()).toBe(
    head,
  );
  const history = (
    await git(tmpRepo.dir, ["log", "--all", "--name-only", "--format="])
  ).stdout;
  expect(history).not.toContain(SEEDED_TRANSCRIPT);

  // Dropping the file clears the refusal; the real work commits alone.
  fs.rmSync(path.join(tmpRepo.dir, SEEDED_TRANSCRIPT));
  const sha = await commitAll(repo, tmpRepo.dir, "factory: task");
  expect(sha).toBeString();
  const committed = (
    await git(tmpRepo.dir, ["show", "--name-only", "--format=", sha!])
  ).stdout;
  expect(committed).toContain("task.txt");
  expect(committed).not.toContain(SEEDED_TRANSCRIPT);
}

/** Every category the rule names refuses a commit, at any repo path. */
async function refusesEveryPrivateKind(
  tmpRepo: TmpRepo,
  repo: Repo,
): Promise<void> {
  for (const rel of PRIVATE_SEEDS) {
    tmpRepo.writeFile(rel, "raw agent io\n");
    await expect(
      commitAll(repo, tmpRepo.dir, `factory: ${rel}`),
    ).rejects.toThrow(rel);
    fs.rmSync(path.join(tmpRepo.dir, rel));
  }
}

/** A transcript already in history stays removable: the refusal is not a trap. */
async function deletesAPrivateFileAlreadyInHistory(
  tmpRepo: TmpRepo,
  repo: Repo,
): Promise<void> {
  const rel = "docs/legacy-transcript.jsonl";
  tmpRepo.writeFile(rel, '{"type":"session"}\n');
  // Seed history the way a pre-guard commit left it.
  tmpRepo.commit("legacy: raw io");
  fs.rmSync(path.join(tmpRepo.dir, rel));

  const sha = await commitAll(repo, tmpRepo.dir, "factory: drop the archive");
  expect(sha).toBeString();
  const committed = (
    await git(tmpRepo.dir, ["show", "--name-only", "--format=", sha!])
  ).stdout;
  expect(committed).toContain(rel);
}

/** `paths` stages only what it names: an unstaged transcript is not the commit's. */
async function commitsGivenPathsOnly(
  tmpRepo: TmpRepo,
  repo: Repo,
): Promise<void> {
  tmpRepo.writeFile(SEEDED_TRANSCRIPT, '{"type":"session"}\n');
  tmpRepo.writeFile("notes.md", "# notes\n");

  const sha = await commitAll(repo, tmpRepo.dir, "factory: intent change", {
    paths: ["notes.md"],
  });
  expect(sha).toBeString();
  const committed = (
    await git(tmpRepo.dir, ["show", "--name-only", "--format=", sha!])
  ).stdout;
  expect(committed).toContain("notes.md");
  expect(committed).not.toContain(SEEDED_TRANSCRIPT);
  const status = (
    await git(tmpRepo.dir, ["status", "--porcelain", "--untracked-files=all"])
  ).stdout;
  expect(status).toContain(`?? ${SEEDED_TRANSCRIPT}`);
}

/** Git reports both sides of a rename; the destination path decides the guard. */
async function commitsRenameOutOfPrivateName(
  tmpRepo: TmpRepo,
  repo: Repo,
): Promise<void> {
  const target = SEEDED_TRANSCRIPT.replace(/\.jsonl$/, ".md");
  tmpRepo.writeFile(SEEDED_TRANSCRIPT, '{"type":"session"}\n');
  // Seed history the way a pre-guard commit left it.
  tmpRepo.commit("legacy: raw io");
  await git(tmpRepo.dir, ["mv", SEEDED_TRANSCRIPT, target]);
  expect(
    (await git(tmpRepo.dir, ["diff", "--cached", "--name-status"])).stdout,
  ).toContain(`R100\t${SEEDED_TRANSCRIPT}\t${target}`);

  const sha = await commitAll(repo, tmpRepo.dir, "factory: rename out");
  expect(sha).toBeString();
  const tree = (
    await git(tmpRepo.dir, ["ls-tree", "-r", "--name-only", "HEAD"])
  ).stdout;
  expect(tree).toContain(target);
  expect(tree).not.toContain(SEEDED_TRANSCRIPT);
}

async function refusesRenameIntoPrivateName(
  tmpRepo: TmpRepo,
  repo: Repo,
): Promise<void> {
  const source = "rename-source.txt";
  tmpRepo.writeFile(source, "rename me\n");
  tmpRepo.commit("seed: rename source");
  const head = (await git(tmpRepo.dir, ["rev-parse", "HEAD"])).stdout.trim();
  fs.mkdirSync(path.dirname(path.join(tmpRepo.dir, SEEDED_TRANSCRIPT)), {
    recursive: true,
  });
  await git(tmpRepo.dir, ["mv", source, SEEDED_TRANSCRIPT]);
  expect(
    (await git(tmpRepo.dir, ["diff", "--cached", "--name-status"])).stdout,
  ).toContain(`R100\t${source}\t${SEEDED_TRANSCRIPT}`);

  const refusal = await commitAll(repo, tmpRepo.dir, "factory: rename in").then(
    () => undefined,
    (err: unknown) => err,
  );
  expect(refusal).toBeInstanceOf(PrivateArtifactError);
  // The new name refuses; the old (public) name is not the one carried forward.
  expect((refusal as Error).message).toContain(SEEDED_TRANSCRIPT);
  expect((refusal as Error).message).not.toContain(source);
  expect((await git(tmpRepo.dir, ["rev-parse", "HEAD"])).stdout.trim()).toBe(
    head,
  );
}

/**
 * Stages a copy of `source`'s committed content at `target`. A modified source
 * is a copy candidate for the plain `git diff --cached` the committer runs.
 */
async function stageCopy(
  tmpRepo: TmpRepo,
  source: string,
  target: string,
): Promise<void> {
  await git(tmpRepo.dir, ["config", "diff.renames", "copies"]);
  const original = "copy me\n";
  tmpRepo.writeFile(source, original);
  tmpRepo.commit("seed: copy source");
  tmpRepo.writeFile(source, `${original}changed\n`);
  fs.mkdirSync(path.dirname(path.join(tmpRepo.dir, target)), {
    recursive: true,
  });
  fs.writeFileSync(path.join(tmpRepo.dir, target), original);
  await git(tmpRepo.dir, ["add", "-A", "--", source, target]);
  expect(
    (await git(tmpRepo.dir, ["diff", "--cached", "--name-status"])).stdout,
  ).toContain(`C100\t${source}\t${target}`);
}

async function commitsCopyIntoPublicName(
  tmpRepo: TmpRepo,
  repo: Repo,
): Promise<void> {
  const target = "copy-public.md";
  await stageCopy(tmpRepo, "copy-source.txt", target);

  const sha = await commitAll(repo, tmpRepo.dir, "factory: copy out");
  expect(sha).toBeString();
  const tree = (
    await git(tmpRepo.dir, ["ls-tree", "-r", "--name-only", "HEAD"])
  ).stdout;
  expect(tree).toContain(target);
}

async function refusesCopyIntoPrivateName(
  tmpRepo: TmpRepo,
  repo: Repo,
): Promise<void> {
  const source = "copy-source.txt";
  await stageCopy(tmpRepo, source, SEEDED_TRANSCRIPT);
  const head = (await git(tmpRepo.dir, ["rev-parse", "HEAD"])).stdout.trim();

  const refusal = await commitAll(repo, tmpRepo.dir, "factory: copy in").then(
    () => undefined,
    (err: unknown) => err,
  );
  expect(refusal).toBeInstanceOf(PrivateArtifactError);
  // The copied-to name refuses; the copied-from name is not carried forward.
  expect((refusal as Error).message).toContain(SEEDED_TRANSCRIPT);
  expect((refusal as Error).message).not.toContain(source);
  expect((await git(tmpRepo.dir, ["rev-parse", "HEAD"])).stdout.trim()).toBe(
    head,
  );
}

/** A staged deletion is still real work, even with no added file beside it. */
async function commitsDeletedOnlyIndex(
  tmpRepo: TmpRepo,
  repo: Repo,
): Promise<void> {
  const rel = "deleted-only.txt";
  tmpRepo.writeFile(rel, "delete me\n");
  tmpRepo.commit("seed: deletion candidate");

  fs.rmSync(path.join(tmpRepo.dir, rel));
  await git(tmpRepo.dir, ["add", "-u", "--", rel]);

  const sha = await commitAll(repo, tmpRepo.dir, "factory: delete only");
  expect(sha).toBeString();
  const committed = (
    await git(tmpRepo.dir, ["show", "--name-only", "--format=", sha!])
  ).stdout;
  expect(committed).toContain(rel);
}

/** Gate scratch (files and an embedded repo) never stages, and the shared exclude file stays untouched. */
async function leavesGateScratchUnstaged(
  tmpRepo: TmpRepo,
  repo: Repo,
): Promise<void> {
  // The operator's own untracked content at the same relative scratch path in
  // the main checkout: a shared info/exclude write would hide it, since a
  // linked worktree resolves that file to the common .git directory.
  tmpRepo.writeFile(path.join(".cache", "gate", "operator.txt"), "operator\n");
  const wt = tmpRepo.createWorktree("gate-scratch");
  const scratch = path.join(wt, ".cache", "gate");
  fs.mkdirSync(path.join(scratch, "embedded"), { recursive: true });
  fs.writeFileSync(path.join(scratch, "out.txt"), "gate output\n", "utf8");
  await git(wt, ["init", "-q", path.join(".cache", "gate", "embedded")]);
  fs.writeFileSync(path.join(wt, "work.txt"), "real work\n", "utf8");

  // Precondition: no ignore covers the scratch dir.
  const ignored = await git(
    wt,
    ["check-ignore", "-q", path.join(".cache", "gate", "out.txt")],
    { allowFail: true },
  );
  expect(ignored.code).toBe(1);

  const excludePath = path.resolve(
    wt,
    (await git(wt, ["rev-parse", "--git-path", "info/exclude"])).stdout.trim(),
  );
  const excludeBefore = fs.existsSync(excludePath)
    ? fs.readFileSync(excludePath, "utf8")
    : null;
  const mainBefore = (await git(tmpRepo.dir, ["status", "--porcelain"])).stdout;
  expect(mainBefore).toContain(".cache");

  const sha = await commitAll(repo, wt, "factory: work", {
    exclude: gateScratchDirs([{ env: { TMPDIR: ".cache/gate" } }]),
  });
  expect(sha).toBeString();
  const committed = (await git(wt, ["show", "--name-only", "--format=", sha!]))
    .stdout;
  expect(committed).toContain("work.txt");
  expect(committed).not.toContain(".cache");
  // Scratch stays on disk, untracked.
  expect(fs.existsSync(path.join(scratch, "out.txt"))).toBe(true);
  expect((await git(wt, ["status", "--porcelain"])).stdout).toContain(
    ".cache/",
  );
  // The shared exclude file and the main checkout are untouched.
  const excludeAfter = fs.existsSync(excludePath)
    ? fs.readFileSync(excludePath, "utf8")
    : null;
  expect(excludeAfter).toBe(excludeBefore);
  expect((await git(tmpRepo.dir, ["status", "--porcelain"])).stdout).toBe(
    mainBefore,
  );
  const mainIgnored = await git(
    tmpRepo.dir,
    ["check-ignore", "-q", path.join(".cache", "gate", "operator.txt")],
    { allowFail: true },
  );
  expect(mainIgnored.code).toBe(1);
}

/** Real `git diff --cached` execs recorded in the shim log. */
function cachedDiffSpawns(logPath: string): number {
  return fs
    .readFileSync(logPath, "utf8")
    .split("\n")
    .filter((line) => line.includes("diff --cached")).length;
}

describe("commitAll staged-diff spawns", () => {
  let tmpRepo: TmpRepo;
  let repo: Repo;

  beforeEach(() => {
    tmpRepo = createTmpRepo();
    repo = new Repo({
      mainRoot: tmpRepo.dir,
      worktreeRoot: tmpRepo.dir,
      identity: { name: "Commit Tester", email: "tester@factory.local" },
    });
  });

  afterEach(() => {
    tmpRepo.cleanup();
  });

  it("reads the staged diff in one exec for a dirty index", async () => {
    tmpRepo.writeFile("counted.txt", "work\n");
    const counter = installGitCounter();
    try {
      fs.writeFileSync(counter.logPath, "");
      const sha = await commitAll(repo, tmpRepo.dir, "factory: counted");
      expect(sha).toBeString();
      expect(cachedDiffSpawns(counter.logPath)).toBe(1);
    } finally {
      counter.restore();
    }
  });

  it("reads the staged diff in one exec for a clean index", async () => {
    const counter = installGitCounter();
    try {
      fs.writeFileSync(counter.logPath, "");
      expect(await commitAll(repo, tmpRepo.dir, "factory: clean")).toBeNull();
      expect(cachedDiffSpawns(counter.logPath)).toBe(1);
    } finally {
      counter.restore();
    }
  });
});
