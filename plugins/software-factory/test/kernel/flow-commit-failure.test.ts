import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { Repo } from "../../src/core/git/repo.js";
import { makeCause } from "../../src/kernel/cause.js";
import { commitStep } from "../../src/kernel/flow-commit.js";
import { finishCleanResolve } from "../../src/kernel/flow-gates.js";
import { settleAfterTurn } from "../../src/kernel/flow-turn.js";
import type { StepRun } from "../../src/kernel/flow-types.js";
import { settleMergeTurn } from "../../src/kernel/merge-conflict.js";
import { RECORD_IDENTITY_KEYS } from "../../src/kernel/store.js";
import type {
  ArtifactStore,
  Cause,
  GoalPaths,
  KernelRuntime,
  RecordEnd,
  RecordStart,
  StepRecord,
  TaskFile,
} from "../../src/kernel/types.js";
import { goalPaths } from "../helpers/goal-paths.js";
import { makeTmp } from "../helpers/tmp.js";
import { createTmpRepo, type TmpRepo } from "../helpers/tmp-repo.js";

const SLUG = "commit-failure";

/** A held index lock makes every `git add` fail, as a crashed git would leave it. */
function lockIndex(repo: TmpRepo): void {
  fs.writeFileSync(path.join(repo.dir, ".git", "index.lock"), "");
}

interface FakeStore {
  store: ArtifactStore;
  starts: RecordStart[];
  ends: RecordEnd[];
  appended: { start: RecordStart; end: RecordEnd }[];
}

/** The record store fake: every opened record must be finished exactly once. */
function fakeStore(): FakeStore {
  const starts: RecordStart[] = [];
  const ends: RecordEnd[] = [];
  const appended: { start: RecordStart; end: RecordEnd }[] = [];
  const store = {
    startRecord: async (start: RecordStart) => {
      starts.push(start);
      const meta: StepRecord = {
        ...start,
        seq: starts.length,
        startedAt: new Date().toISOString(),
      };
      return {
        dir: path.join(starts.length.toString(), "dir"),
        meta,
        outcomePath: "outcome.yaml",
        finish: async (end: RecordEnd) => {
          ends.push(end);
          return { ...meta, ...end };
        },
      };
    },
    appendRecord: async (start: RecordStart, end: RecordEnd) => {
      appended.push({ start, end });
      return {
        ...start,
        seq: appended.length,
        startedAt: new Date().toISOString(),
        ...end,
      };
    },
  } as unknown as ArtifactStore;
  return { store, starts, ends, appended };
}

function runtimeFor(
  repo: TmpRepo,
  paths: GoalPaths,
  fake: FakeStore,
): KernelRuntime {
  return {
    repo: new Repo({ mainRoot: repo.dir, worktreeRoot: paths.worktreeRoot }),
    paths,
    repoPaths: [paths],
    store: fake.store,
    configs: { repo: { gates: [] } },
  } as unknown as KernelRuntime;
}

function expectCommitFailure(end: RecordEnd, fake: FakeStore): void {
  expect(end.ok).toBe(false);
  expect(end.cause?.kind).toBe("failed");
  // The park cause carries the git stderr, so the PM sees the real failure.
  expect(end.cause?.detail).toContain("index.lock");
  for (const key of RECORD_IDENTITY_KEYS) {
    expect(end).not.toHaveProperty(key);
  }
  // Exactly one commit record, and it ended: no record is left in flight.
  expect(fake.starts).toHaveLength(1);
  expect(fake.ends).toHaveLength(1);
}

describe("a thrown mechanical commit ends its record and parks", () => {
  it("commitStep finishes ok:false with the git stderr instead of throwing", async () => {
    const repo = createTmpRepo();
    const tmp = makeTmp("factory-commit-failure-");
    const fake = fakeStore();
    const runtime = runtimeFor(repo, goalPaths(repo.dir, tmp), fake);
    repo.writeFile("task.txt", "v1\n");
    const head = repo.git(["rev-parse", "HEAD"]).stdout;
    lockIndex(repo);

    const end = await commitStep(
      runtime,
      { iteration: 1, slug: SLUG, round: 2 },
      repo.dir,
      `factory: ${SLUG} implement r2`,
    );

    expectCommitFailure(end, fake);
    expect(repo.git(["rev-parse", "HEAD"]).stdout).toBe(head);
  });

  it("settleMergeTurn finishes ok:false with the git stderr instead of throwing", async () => {
    const repo = createTmpRepo();
    const tmp = makeTmp("factory-commit-failure-settle-");
    const fake = fakeStore();
    const runtime = runtimeFor(repo, goalPaths(repo.dir, tmp), fake);
    repo.writeFile("task.txt", "v1\n");
    lockIndex(repo);

    const end = await settleMergeTurn(
      runtime,
      { iteration: 1, slug: SLUG, round: 2 },
      repo.dir,
      `factory: ${SLUG} merge integration head`,
    );

    expectCommitFailure(end, fake);
  });

  it("finishCleanResolve appends the failed resolve record and parks", async () => {
    const repo = createTmpRepo();
    const tmp = makeTmp("factory-commit-failure-resolve-");
    const fake = fakeStore();
    const runtime = runtimeFor(repo, goalPaths(repo.dir, tmp), fake);
    repo.writeFile("task.txt", "v1\n");
    lockIndex(repo);
    const task = { slug: SLUG } as TaskFile;

    const result = await finishCleanResolve(
      runtime,
      task,
      { iteration: 1, slug: SLUG, round: 2, revision: 1 },
      "resolve",
      repo.dir,
      new Set(),
      [],
    );

    expect(result).toEqual({});
    expect(fake.appended).toHaveLength(2);
    const resolve = fake.appended[0]!;
    expect(resolve.start.step).toBe("resolve");
    expect(resolve.end.ok).toBe(false);
    expect(resolve.end.cause?.kind).toBe("failed");
    expect(resolve.end.cause?.detail).toContain("index.lock");
    const park = fake.appended[1]!;
    expect(park.start.step).toBe("park");
    expect(park.end.cause).toEqual(resolve.end.cause);
  });

  it("settleAfterTurn parks the task on a failed settle record", async () => {
    const repo = createTmpRepo();
    const tmp = makeTmp("factory-commit-failure-park-");
    const fake = fakeStore();
    const runtime = runtimeFor(repo, goalPaths(repo.dir, tmp), fake);
    const cause: Cause = makeCause("failed", "git add -A failed: index.lock");
    const run = {
      runtime,
      task: { slug: SLUG, revision: 3, epic: "main" },
      state: { round: 2 },
      iteration: 1,
      step: { id: "implement" },
      ensured: { path: repo.dir },
      tracked: { timedOut: () => false },
      startHead: repo.git(["rev-parse", "HEAD"]).stdout,
      breach: undefined,
      pendingResolve: null,
    } as unknown as StepRun;
    const result = {
      record: { ok: false, cause },
      outcome: undefined,
    } as unknown as Awaited<ReturnType<typeof settleAfterTurn>> extends never
      ? never
      : Parameters<typeof settleAfterTurn>[1];

    const settled = await settleAfterTurn(run, result);

    // The step ends here: no gates or outcome handling run on the uncommitted tree.
    expect(settled).toEqual({});
    expect(fake.appended).toHaveLength(1);
    expect(fake.appended[0]!.start.step).toBe("park");
    expect(fake.appended[0]!.end.cause).toEqual(cause);
  });
});
