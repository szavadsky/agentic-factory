import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { treeFile } from "../../scripts/tree-file.js";
import { removeTreeSync } from "../../src/core/fs-retry.js";
import { commitAll } from "../../src/core/git/commit.js";
import { git } from "../../src/core/git/exec.js";
import { Repo } from "../../src/core/git/repo.js";
import { commitStep } from "../../src/kernel/flow-commit.js";
import { stagePendingMerges } from "../../src/kernel/flow-pending.js";
import type { StepRun } from "../../src/kernel/flow-types.js";
import { gateScratchDirs } from "../../src/kernel/gate-command.js";
import { settleMergeTurn } from "../../src/kernel/merge-conflict.js";
import type {
  ArtifactStore,
  GoalPaths,
  KernelRuntime,
  RecordEnd,
  RecordStart,
  StepRecord,
} from "../../src/kernel/types.js";
import { goalPaths } from "../helpers/goal-paths.js";
import { makeTmp } from "../helpers/tmp.js";
import { createTmpRepo, type TmpRepo } from "../helpers/tmp-repo.js";

const SCRATCH_REL = path.join(".cache", "gate");
const SCRATCH_GATES = [{ env: { TMPDIR: ".cache/gate" } }] as const;
const SLUG = "scratch-staging";
const TRACKED_HEAD_CONTENT = "head-content\n";
const TRACKED_DIRTY_CONTENT = "dirty-scratch\n";

type ScratchMode =
  | "unignored"
  | "ignored"
  | "empty-unignored"
  | "empty-ignored"
  | "tracked-ignored";

const ALL_MODES: ScratchMode[] = [
  "unignored",
  "ignored",
  "empty-unignored",
  "empty-ignored",
  "tracked-ignored",
];

async function seedTrackedIgnoredScratch(
  tmpRepo: TmpRepo,
  scratchRel = SCRATCH_REL,
): Promise<void> {
  tmpRepo.writeFile(".gitignore", ".cache\n");
  tmpRepo.writeFile(path.join(scratchRel, "tracked.txt"), TRACKED_HEAD_CONTENT);
  await git(tmpRepo.dir, ["add", "-A", "-f"]);
  await git(tmpRepo.dir, ["commit", "-q", "-m", "seed tracked scratch"]);
}

async function setupScratch(
  wt: string,
  mode: ScratchMode,
  scratchRel = SCRATCH_REL,
): Promise<string> {
  const ignored =
    mode === "ignored" ||
    mode === "empty-ignored" ||
    mode === "tracked-ignored";
  if (ignored) {
    fs.writeFileSync(path.join(wt, ".gitignore"), ".cache\n", "utf8");
  }
  const scratchDir = path.join(wt, scratchRel);
  const empty = mode === "empty-unignored" || mode === "empty-ignored";
  if (empty) {
    fs.mkdirSync(scratchDir, { recursive: true });
  } else {
    fs.mkdirSync(path.join(scratchDir, "embedded"), { recursive: true });
    fs.writeFileSync(path.join(scratchDir, "out.txt"), "gate output\n", "utf8");
    if (mode === "tracked-ignored") {
      fs.writeFileSync(
        path.join(scratchDir, "tracked.txt"),
        TRACKED_DIRTY_CONTENT,
        "utf8",
      );
    }
    await git(wt, ["init", "-q", path.join(scratchRel, "embedded")]);
    const probe = await git(
      wt,
      ["check-ignore", "--no-index", "-q", path.join(scratchRel, "out.txt")],
      { allowFail: true },
    );
    expect(probe.code).toBe(ignored ? 0 : 1);
  }
  return scratchDir;
}

async function assertTrackedScratchUnchanged(
  wt: string,
  commitRef: string,
  scratchRel = SCRATCH_REL,
): Promise<void> {
  const rel = path.posix.join(
    scratchRel.replaceAll(path.sep, "/"),
    "tracked.txt",
  );
  const inCommit = (await git(wt, ["show", `${commitRef}:${rel}`])).stdout;
  expect(inCommit).toBe(TRACKED_HEAD_CONTENT.trimEnd());
  expect(
    fs.readFileSync(path.join(wt, scratchRel, "tracked.txt"), "utf8"),
  ).toBe(TRACKED_DIRTY_CONTENT);
}

function runtimeFor(
  tmpRepo: TmpRepo,
  paths: GoalPaths,
  gates: readonly { env: Record<string, string> }[] = SCRATCH_GATES,
): KernelRuntime {
  let seq = 0;
  const store = {
    startRecord: async (start: RecordStart) => {
      const meta: StepRecord = {
        ...start,
        seq: ++seq,
        startedAt: new Date().toISOString(),
      };
      return {
        dir: path.join(paths.recordsDir, "unused"),
        meta,
        outcomePath: path.join(paths.recordsDir, "unused", "outcome.yaml"),
        finish: async (end: RecordEnd) => ({ ...meta, ...end }),
      };
    },
  } as unknown as ArtifactStore;
  return {
    repo: new Repo({ mainRoot: tmpRepo.dir, worktreeRoot: paths.worktreeRoot }),
    paths,
    repoPaths: [paths],
    store,
    configs: { repo: { gates } },
  } as unknown as KernelRuntime;
}

/** Leaves a resolved merge in flight (`MERGE_HEAD` present, `clash.txt` resolved). */
async function setupPendingMerge(
  tmpRepo: TmpRepo,
  wt: string,
  mode?: ScratchMode,
): Promise<string> {
  if (mode === "tracked-ignored") {
    await seedTrackedIgnoredScratch(tmpRepo);
  }
  tmpRepo.writeFile("clash.txt", "base\n");
  tmpRepo.commit("base");
  await git(wt, ["checkout", "-q", "-b", "branch-a"]);
  fs.writeFileSync(path.join(wt, "clash.txt"), "branch-a\n", "utf8");
  await git(wt, ["commit", "-q", "-am", "branch-a"]);
  await git(wt, ["checkout", "-q", "main"]);
  fs.writeFileSync(path.join(wt, "clash.txt"), "main\n", "utf8");
  await git(wt, ["commit", "-q", "-am", "main"]);
  const head = (await git(wt, ["rev-parse", "branch-a"])).stdout.trim();
  await git(wt, ["merge", "branch-a"], { allowFail: true });
  fs.writeFileSync(path.join(wt, "clash.txt"), "resolved\n", "utf8");
  return head;
}

describe("gate scratch staging across all three staging sites", () => {
  let tmpRepo: TmpRepo;
  let tmpDir: string;
  let repo: Repo;

  beforeEach(() => {
    tmpRepo = createTmpRepo();
    tmpDir = makeTmp("factory-scratch-staging-");
    repo = new Repo({
      mainRoot: tmpRepo.dir,
      worktreeRoot: tmpDir,
      identity: { name: "Scratch Tester", email: "scratch@factory.local" },
    });
  });

  afterEach(() => {
    tmpRepo.cleanup();
    if (fs.existsSync(tmpDir)) {
      removeTreeSync(tmpDir);
    }
  });

  it.each<ScratchMode>(ALL_MODES)(
    "commitAll commits work and omits scratch (%s)",
    async (mode) => {
      if (mode === "tracked-ignored") {
        await seedTrackedIgnoredScratch(tmpRepo);
      }
      const wt = tmpRepo.createWorktree(`commit-${mode}`);
      await setupScratch(wt, mode);
      fs.writeFileSync(path.join(wt, "work.txt"), "real work\n", "utf8");

      const sha = await commitAll(repo, wt, "factory: work", {
        exclude: gateScratchDirs(SCRATCH_GATES),
      });

      expect(sha).toBeString();
      if (!sha) throw new Error("expected commit sha");
      const committed = (
        await git(wt, ["show", "--name-only", "--format=", sha])
      ).stdout;
      expect(committed).toContain("work.txt");
      expect(committed).not.toContain(".cache");
      if (mode === "tracked-ignored") {
        await assertTrackedScratchUnchanged(wt, sha);
      }
    },
  );

  it.each<ScratchMode>(ALL_MODES)(
    "settleMergeTurn commits work and omits scratch (%s)",
    async (mode) => {
      const paths = goalPaths(tmpRepo.dir, tmpDir);
      const runtime = runtimeFor(tmpRepo, paths);
      await setupPendingMerge(tmpRepo, tmpRepo.dir, mode);
      await setupScratch(tmpRepo.dir, mode);
      tmpRepo.writeFile("work.txt", "real work\n");

      const end = await settleMergeTurn(
        runtime,
        { iteration: 1, slug: SLUG, round: 1 },
        tmpRepo.dir,
        `factory: ${SLUG} merge integration head`,
      );

      expect(end.ok).not.toBe(false);
      expect(end.commit).toBeString();
      if (!end.commit) throw new Error("expected settleMergeTurn commit");
      const committed = tmpRepo.git([
        "show",
        "--name-only",
        "--format=",
        end.commit,
      ]).stdout;
      expect(committed).toContain("work.txt");
      expect(committed).not.toContain(".cache");
      if (mode === "tracked-ignored") {
        await assertTrackedScratchUnchanged(tmpRepo.dir, end.commit);
      }
    },
  );

  it.each<ScratchMode>(ALL_MODES)(
    "stagePendingMerges stages merge and omits scratch (%s)",
    async (mode) => {
      const paths = goalPaths(tmpRepo.dir, tmpDir);
      const runtime = runtimeFor(tmpRepo, paths);
      const head = await setupPendingMerge(tmpRepo, tmpRepo.dir, mode);
      await setupScratch(tmpRepo.dir, mode);
      tmpRepo.writeFile("work.txt", "real work\n");
      const run = {
        runtime,
        ensured: {
          path: tmpRepo.dir,
          repos: [{ repoRoot: tmpRepo.dir, path: tmpRepo.dir }],
        },
        pendingResolve: [
          {
            repo: path.basename(tmpRepo.dir),
            repoRoot: tmpRepo.dir,
            head,
            paths: ["clash.txt"],
          },
        ],
      } as unknown as StepRun;

      const clean = await stagePendingMerges(run);

      expect(clean).toBe(true);
      expect(tmpRepo.git(["ls-files", "--unmerged"]).stdout).toBe("");
      const staged = tmpRepo.git(["diff", "--cached", "--name-only"]).stdout;
      expect(staged).toContain("clash.txt");
      expect(staged).toContain("work.txt");
      expect(staged).not.toContain(".cache");

      await git(tmpRepo.dir, ["commit", "-m", "factory: pending merge"], {
        env: repo.identityEnv(),
      });
      const committed = tmpRepo.git([
        "show",
        "--name-only",
        "--format=",
        "HEAD",
      ]).stdout;
      expect(committed).toContain("clash.txt");
      expect(committed).toContain("work.txt");
      expect(committed).not.toContain(".cache");
      if (mode === "tracked-ignored") {
        await assertTrackedScratchUnchanged(tmpRepo.dir, "HEAD");
      }
    },
  );

  it("commitAll returns null when only a tracked file under an ignored scratch dir changed", async () => {
    await seedTrackedIgnoredScratch(tmpRepo);
    const wt = tmpRepo.createWorktree("tracked-only");
    await setupScratch(wt, "tracked-ignored");
    await git(wt, ["add", ".gitignore"]);

    const sha = await commitAll(repo, wt, "factory: no work", {
      exclude: gateScratchDirs(SCRATCH_GATES),
    });

    expect(sha).toBeNull();
  });

  it("commitAll handles mixed ignored and unignored scratch dirs written as ./x or x/", async () => {
    await seedTrackedIgnoredScratch(tmpRepo);
    const wt = tmpRepo.createWorktree("mixed-normalized");
    await setupScratch(wt, "tracked-ignored", SCRATCH_REL);
    await setupScratch(wt, "unignored", "tmp-scratch");
    fs.writeFileSync(path.join(wt, "work.txt"), "real work\n", "utf8");

    const sha = await commitAll(repo, wt, "factory: mixed", {
      exclude: gateScratchDirs([
        { env: { TMPDIR: "./.cache/gate", OTHER: "tmp-scratch/" } },
        { env: { TMPDIR2: ".cache/gate/", OTHER2: "./tmp-scratch" } },
      ]),
    });

    expect(sha).toBeString();
    if (!sha) throw new Error("expected commit sha");
    const committed = (await git(wt, ["show", "--name-only", "--format=", sha]))
      .stdout;
    expect(committed).toContain("work.txt");
    expect(committed).not.toContain(".cache");
    expect(committed).not.toContain("tmp-scratch");
    await assertTrackedScratchUnchanged(wt, sha);
  });

  it.each(["ignored", "unignored"] as const)(
    "commitAll works in a repo with no HEAD yet (%s)",
    async (mode) => {
      const unbornDir = makeTmp(`factory-unborn-${mode}-`);
      try {
        await git(unbornDir, ["init", "-b", "main"]);
        const unbornRepo = new Repo({
          mainRoot: unbornDir,
          worktreeRoot: unbornDir,
          identity: { name: "Scratch Tester", email: "scratch@factory.local" },
        });
        const scratchRel = mode === "ignored" ? SCRATCH_REL : "tmp-scratch";
        await setupScratch(unbornDir, mode, scratchRel);
        fs.writeFileSync(
          path.join(unbornDir, "work.txt"),
          "initial work\n",
          "utf8",
        );

        const sha = await commitAll(unbornRepo, unbornDir, "initial commit", {
          exclude: gateScratchDirs([{ env: { TMPDIR: `./${scratchRel}/` } }]),
        });

        expect(sha).toBeString();
        if (!sha) throw new Error("expected commit sha");
        const committed = (
          await git(unbornDir, ["show", "--name-only", "--format=", sha])
        ).stdout;
        expect(committed).toContain("work.txt");
        expect(committed).not.toContain(scratchRel);
      } finally {
        removeTreeSync(unbornDir);
      }
    },
  );

  it("a review turn's commit omits its .review-tmp copies under this repository's ignore rules", async () => {
    const rules = treeFile(".gitignore");
    if (rules === undefined) throw new Error("tree carries no .gitignore");
    tmpRepo.writeFile(".gitignore", fs.readFileSync(rules, "utf8"));
    tmpRepo.writeFile("work.txt", "v1\n");
    tmpRepo.commit("seed", [".gitignore", "work.txt"]);
    for (const copy of [
      ".review-tmp/base/prompt.md",
      ".review-tmp/renders.json",
      "plugins/software-factory/.review-tmp/goal/prompt.md",
    ]) {
      tmpRepo.writeFile(copy, "scratch copy\n");
    }
    tmpRepo.writeFile("work.txt", "v2\n");
    tmpRepo.writeFile("added.txt", "new\n");

    const end = await commitStep(
      runtimeFor(tmpRepo, goalPaths(tmpRepo.dir, tmpDir)),
      { iteration: 1, slug: SLUG, round: 1 },
      tmpRepo.dir,
      `factory: ${SLUG} review r1`,
    );

    if (!end.commit) throw new Error("expected review turn commit");
    const committed = tmpRepo.git([
      "show",
      "--name-only",
      "--format=",
      end.commit,
    ]).stdout;
    expect(committed.trim().split("\n").sort()).toEqual([
      "added.txt",
      "work.txt",
    ]);
  });
});
