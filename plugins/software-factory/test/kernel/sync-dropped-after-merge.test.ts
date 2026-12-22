import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { dispatch } from "../../src/cli/dispatch.js";
import { FakeHarness } from "../../src/harness/fake/index.js";
import { statusGoal } from "../../src/cli/commands/goal.js";
import {
  loadConfigs,
  resolveGoalPaths,
  resolveLaunchTarget,
} from "../../src/kernel/config.js";
import { syncTaskBranch } from "../../src/kernel/flow-sync.js";
import { stepRecordSchema } from "../../src/kernel/record-schema.js";
import { statusSchema } from "../../src/kernel/status-schema.js";
import { createArtifactStore } from "../../src/kernel/store-backend.js";
import {
  acceptedSyncDropsForTask,
  recordAcceptedSyncDrop,
} from "../../src/kernel/sync-drop-acceptance.js";
import type { KernelRuntime } from "../../src/kernel/types.js";
import { syncSiblingRepos } from "../../src/kernel/steward/sibling-sync.js";
import { ensureTaskWorktree } from "../../src/kernel/worktree.js";
import { syncBranch } from "../../src/kernel/worktree/sync.js";
import { resolvedMerge } from "../helpers/resolved-merge.js";
import { syncBranchRuntime as runtimeFor } from "../helpers/sync-runtime.js";
import { createTmpRepo, type TmpRepo } from "../helpers/tmp-repo.js";
import { task } from "./helpers.js";
import {
  commitOnBranch,
  makeRepoSetRuntime,
  makeWorkspace,
} from "./multirepo-landing-helpers.js";
import { cleanupFlowRepo } from "./s2-helpers.js";

let repo: TmpRepo;

beforeEach(() => {
  repo = createTmpRepo();
});

afterEach(() => {
  repo.cleanup();
});

const sync = (wt: string) => syncBranch(runtimeFor("main", repo.dir), wt);

/** Writes (`null` deletes) worktree files and commits them on the task branch. */
function commitTask(wt: string, files: Record<string, string | null>): void {
  for (const [name, content] of Object.entries(files)) {
    if (content === null) fs.rmSync(path.join(wt, name));
    else fs.writeFileSync(path.join(wt, name), content);
  }
  repo.git(["add", "-A"], { cwd: wt });
  repo.git(["commit", "-m", "later task change"], { cwd: wt });
}

describe("syncBranch on a task change made after the sync merge", () => {
  it.each([
    ["deletes the file", null],
    ["reverts the file to the base version", "base\n"],
    ["reverts the file to the pre-merge task version", "task\n"],
  ])(
    "stays current on every later sync when the task %s",
    async (_name, content) => {
      const { wt } = resolvedMerge(repo, "goal\n");
      commitTask(wt, { "f.txt": content });
      expect((await sync(wt)).kind).toBe("current");
      repo.writeFile("h.txt", "h\n");
      repo.commit("unrelated goal change");
      repo.git(["merge", "main"], { cwd: wt });
      expect((await sync(wt)).kind).toBe("current");
    },
    300_000,
  );

  it("stays current when the task deletes a goal-added file the merge brought in", async () => {
    repo.writeFile("f.txt", "base\n");
    repo.commit("base");
    repo.createBranch("task");
    const wt = repo.createWorktree("task");
    commitTask(wt, { "task.txt": "task\n" });
    repo.writeFile("new.txt", "new\n");
    repo.commit("goal adds new");
    repo.git(["merge", "main"], { cwd: wt });
    commitTask(wt, { "new.txt": null });
    expect((await sync(wt)).kind).toBe("current");
  }, 300_000);

  it("stays current when the task moves a file the merge kept the goal edit of", async () => {
    const { wt } = resolvedMerge(repo, "goal\n");
    repo.git(["mv", "f.txt", "moved.txt"], { cwd: wt });
    repo.git(["commit", "-m", "later task change"], { cwd: wt });
    expect((await sync(wt)).kind).toBe("current");
    repo.writeFile("h.txt", "h\n");
    repo.commit("unrelated goal change");
    repo.git(["merge", "main"], { cwd: wt });
    expect((await sync(wt)).kind).toBe("current");
  }, 300_000);

  it("still flags a dropped goal edit once the task deletes the file", async () => {
    const { wt } = resolvedMerge(repo, "task\n");
    commitTask(wt, { "f.txt": null });
    expect(await sync(wt)).toMatchObject({
      kind: "dropped",
      paths: ["f.txt"],
    });
  }, 300_000);

  it("flags only the edit the merge lost beside a deliberate delete", async () => {
    repo.writeFile("f.txt", "base\n");
    repo.writeFile("g.txt", "base\n");
    repo.commit("base");
    repo.createBranch("task");
    const wt = repo.createWorktree("task");
    commitTask(wt, { "g.txt": "task\n" });
    repo.writeFile("f.txt", "goal\n");
    repo.writeFile("g.txt", "goal\n");
    repo.commit("goal change");
    // The resolution keeps the goal's f.txt and loses its g.txt.
    expect(
      repo.git(["merge", "main"], { cwd: wt, allowFail: true }).code,
    ).not.toBe(0);
    commitTask(wt, { "g.txt": "task\n" });
    commitTask(wt, { "f.txt": null });
    expect(await sync(wt)).toMatchObject({
      kind: "dropped",
      paths: ["g.txt"],
    });
  }, 300_000);
});

/** Initializes a goal with one task file so CLI and flow-sync share a real store. */
async function initGoalWithTask(slug: string) {
  repo.writeFile(".factory/repo.yaml", "baseBranch: main\n");
  repo.commit("repo config");
  expect(await dispatch(["init", "--repo", repo.dir, "--goal", "demo"])).toBe(
    0,
  );
  const target = resolveLaunchTarget(repo.dir);
  const configs = loadConfigs(target);
  const paths = resolveGoalPaths(configs, target, "demo");
  const store = createArtifactStore(paths, configs.process.taskTypes);
  await store.writeFile(
    `tasks/${slug}.md`,
    `---\nslug: ${slug}\ntitle: Test task\ntype: development\ndeps: []\n---\n\nTest.\n`,
  );
  const runtime = {
    paths: { ...paths, integrationBranch: "main" },
    repoPaths: [{ ...paths, integrationBranch: "main" }],
    repo: { identityEnv: () => ({}) },
    repos: new Map([[path.resolve(repo.dir), { identityEnv: () => ({}) }]]),
    configs,
    store,
  } as unknown as KernelRuntime;
  return { store, runtime };
}

/** Creates a modify/delete conflict where the goal edits `files` and the task deletes them, resolved by keeping the deletion. */
function modifyDeleteConflict(files: string[]): {
  wt: string;
  mergeCommit: string;
  baseCommit: string;
} {
  for (const name of files) repo.writeFile(name, "base\n");
  const baseCommit = repo.commit("base");
  repo.createBranch("task");
  const wt = repo.createWorktree("task");
  commitTask(
    wt,
    Object.fromEntries(files.map((name) => [name, null] as const)),
  );
  for (const name of files) repo.writeFile(name, "goal\n");
  repo.commit("goal modifies deleted files");
  expect(
    repo.git(["merge", "main"], { cwd: wt, allowFail: true }).code,
  ).not.toBe(0);
  for (const name of files) repo.git(["rm", name], { cwd: wt });
  repo.git(["commit", "-m", "resolve keeping delete"], { cwd: wt });
  const mergeCommit = repo
    .git(["rev-parse", "HEAD"], { cwd: wt })
    .stdout.trim();
  return { wt, mergeCommit, baseCommit };
}

/** Accepts each path in `acceptOrder` via the CLI, checking remaining conflicts and that records/status preserve every accepted path verbatim. */
async function acceptWhitespacePaths(
  slug: string,
  files: string[],
  acceptOrder: string[],
): Promise<void> {
  const { store, runtime } = await initGoalWithTask(slug);
  const { wt, mergeCommit } = modifyDeleteConflict(files);
  const meta = { iteration: 1, slug, round: 1, revision: 0 };
  const accept = (p: string) =>
    dispatch([
      "accept-sync-drop",
      "--repo",
      repo.dir,
      "--goal",
      "demo",
      "--task",
      slug,
      "--merge",
      mergeCommit,
      "--reason",
      `accepted ${JSON.stringify(p)}`,
      p,
    ]);

  const sortedFiles = [...files].sort();
  expect(await accept("")).toBe(1);
  expect(await syncTaskBranch(runtime, meta, { path: wt })).toMatchObject({
    kind: "conflict",
    paths: sortedFiles,
  });
  for (const [index, p] of acceptOrder.entries()) {
    expect(await accept(p)).toBe(0);
    const accepted = new Set(acceptOrder.slice(0, index + 1));
    const remaining = sortedFiles.filter((file) => !accepted.has(file));
    expect(await syncTaskBranch(runtime, meta, { path: wt })).toMatchObject(
      remaining.length === 0
        ? { kind: "ready" }
        : { kind: "conflict", paths: remaining },
    );
  }

  const acceptedPaths = acceptOrder.map((p) => [p]);
  const records = (await store.listRecords()).filter(
    (r) => r.step === "sync-drop-accepted",
  );
  expect(records.map((r) => r.acceptedSyncDrop?.paths)).toEqual(acceptedPaths);
  const status = await statusGoal(repo.dir, "demo", { json: true });
  expect(status.acceptedSyncDrops?.map((e) => e.paths)).toEqual(acceptedPaths);
}

describe("accept-sync-drop escape for deliberate modify/delete resolutions", () => {
  it("flags an unaccepted modify/delete resolution, then clears only the accepted merge and path while recording the reason in status", async () => {
    const { store, runtime } = await initGoalWithTask("del-task");
    const { wt, mergeCommit, baseCommit } = modifyDeleteConflict([
      "f.txt",
      "g.txt",
    ]);
    const meta = { iteration: 1, slug: "del-task", round: 1, revision: 0 };

    // Before acceptance, both files are flagged.
    expect(await sync(wt)).toMatchObject({
      kind: "dropped",
      paths: ["f.txt", "g.txt"],
    });
    expect(await syncTaskBranch(runtime, meta, { path: wt })).toMatchObject({
      kind: "conflict",
      paths: ["f.txt", "g.txt"],
    });

    const accept = (merge: string, reason: string, file: string) =>
      dispatch([
        "accept-sync-drop",
        "--repo",
        repo.dir,
        "--goal",
        "demo",
        "--task",
        "del-task",
        "--merge",
        merge,
        "--reason",
        reason,
        file,
      ]);

    // Reject blank reason and non-merge commit loudly.
    expect(await accept(mergeCommit, "   ", "f.txt")).toBe(1);
    expect(await accept(baseCommit, "not a merge", "f.txt")).toBe(1);

    // Accepting f.txt alone leaves g.txt flagged.
    expect(
      await accept(
        mergeCommit.slice(0, 10),
        "f.txt was intentionally removed",
        "f.txt",
      ),
    ).toBe(0);
    expect(await syncTaskBranch(runtime, meta, { path: wt })).toMatchObject({
      kind: "conflict",
      paths: ["g.txt"],
    });

    // Accepting g.txt clears the merge even across later unrelated goal merges.
    expect(
      await accept(mergeCommit, "g.txt was intentionally removed", "g.txt"),
    ).toBe(0);
    expect(await syncTaskBranch(runtime, meta, { path: wt })).toMatchObject({
      kind: "ready",
    });

    const records = await store.listRecords();
    const acceptedRecords = records.filter(
      (r) => r.step === "sync-drop-accepted",
    );
    expect(acceptedRecords).toHaveLength(2);
    for (const rec of acceptedRecords) stepRecordSchema.parse(rec);
    expect(
      acceptedSyncDropsForTask(records, "del-task").get(mergeCommit),
    ).toEqual(new Set(["f.txt", "g.txt"]));

    const status = await statusGoal(repo.dir, "demo", { json: true });
    expect(status.statusJson).toBeDefined();
    const snapshot = statusSchema.parse(JSON.parse(status.statusJson!));
    expect(snapshot.acceptedSyncDrops).toEqual(status.acceptedSyncDrops);
    expect(status.acceptedSyncDrops).toMatchObject([
      {
        slug: "del-task",
        merge: mergeCommit,
        paths: ["f.txt"],
        reason: "f.txt was intentionally removed",
      },
      {
        slug: "del-task",
        merge: mergeCommit,
        paths: ["g.txt"],
        reason: "g.txt was intentionally removed",
      },
    ]);

    // Unrelated later goal merge still stays ready.
    repo.writeFile("h.txt", "h\n");
    repo.commit("unrelated goal change");
    repo.git(["merge", "main"], { cwd: wt });
    expect(await syncTaskBranch(runtime, meta, { path: wt })).toMatchObject({
      kind: "ready",
    });

    // A later merge that drops a new goal edit to f.txt is still flagged.
    repo.writeFile("f.txt", "goal-v2\n");
    repo.commit("goal re-adds f");
    expect(
      repo.git(["merge", "main"], { cwd: wt, allowFail: true }).code,
    ).not.toBe(0);
    repo.git(["rm", "f.txt"], { cwd: wt });
    repo.git(["commit", "-m", "drop goal-v2"], { cwd: wt });
    expect(await syncTaskBranch(runtime, meta, { path: wt })).toMatchObject({
      kind: "conflict",
      paths: ["f.txt"],
    });
  }, 300_000);

  it("flags a delete after a restored drop and clears it only once that merge and path are accepted", async () => {
    const { store, runtime } = await initGoalWithTask("restore-task");
    const { wt } = resolvedMerge(repo, "task\n");
    const mergeCommit = repo
      .git(["rev-parse", "HEAD"], { cwd: wt })
      .stdout.trim();
    commitTask(wt, { "f.txt": "goal\n" });
    expect((await sync(wt)).kind).toBe("current");
    commitTask(wt, { "f.txt": null });
    const meta = { iteration: 1, slug: "restore-task", round: 1, revision: 0 };
    expect(await syncTaskBranch(runtime, meta, { path: wt })).toMatchObject({
      kind: "conflict",
      paths: ["f.txt"],
    });
    expect(
      await dispatch([
        "accept-sync-drop",
        "--repo",
        repo.dir,
        "--goal",
        "demo",
        "--task",
        "restore-task",
        "--merge",
        mergeCommit,
        "--reason",
        "deliberate removal after review",
        "f.txt",
      ]),
    ).toBe(0);
    expect(await syncTaskBranch(runtime, meta, { path: wt })).toMatchObject({
      kind: "ready",
    });
    expect(
      (await store.listRecords()).some((r) => r.step === "sync-drop-accepted"),
    ).toBe(true);
  }, 300_000);

  it("preserves exact leading whitespace in accepted paths", async () => {
    await acceptWhitespacePaths(
      "ws-leading-task",
      [" report.txt", "report.txt"],
      ["report.txt", " report.txt"],
    );
  }, 300_000);

  // Windows cannot create filenames ending in a space.
  it.skipIf(process.platform === "win32")(
    "preserves exact trailing whitespace in accepted paths",
    async () => {
      await acceptWhitespacePaths(
        "ws-trailing-task",
        ["report.txt", "report.txt "],
        ["report.txt", "report.txt "],
      );
    },
    300_000,
  );
});

describe("multi-repo sibling sync-drop acceptance", () => {
  it("accepts a sibling sync drop only for the named repo", async () => {
    const { projects, goal } = makeWorkspace(2, [
      { id: "green", command: "true" },
    ]);
    const sibling = projects[1]!;
    try {
      const runtime = await makeRepoSetRuntime(projects, goal, {
        fake: new FakeHarness({ id: "fake" }),
      });
      const file = task("alpha");
      await runtime.store.writeTask(file);
      commitOnBranch(
        sibling,
        runtime.paths.integrationBranch,
        "clash.txt",
        "base\n",
        "base clash",
      );
      const ensured = await ensureTaskWorktree(runtime, file);
      const primaryWt = ensured.repos[0]!.path;
      const siblingWt = ensured.repos[1]!.path;
      sibling.git(["rm", "clash.txt"], { cwd: siblingWt });
      sibling.git(["commit", "-m", "delete clash"], { cwd: siblingWt });
      const goalHead = commitOnBranch(
        sibling,
        runtime.paths.integrationBranch,
        "clash.txt",
        "goal\n",
        "goal clash",
      );
      expect(
        sibling.git(["merge", goalHead], { cwd: siblingWt, allowFail: true })
          .code,
      ).not.toBe(0);
      sibling.git(["rm", "clash.txt"], { cwd: siblingWt });
      sibling.git(["commit", "-m", "resolve keeping deletion"], {
        cwd: siblingWt,
      });
      const merge = sibling
        .git(["rev-parse", "HEAD"], { cwd: siblingWt })
        .stdout.trim();
      const parents = sibling
        .git(["rev-list", "--parents", "-n", "1", merge], { cwd: siblingWt })
        .stdout.trim()
        .split(/\s+/);
      expect(parents.length).toBeGreaterThanOrEqual(3);
      expect(
        sibling.git(["merge-base", "--is-ancestor", goalHead, "HEAD"], {
          cwd: siblingWt,
        }).code,
      ).toBe(0);
      expect(fs.existsSync(path.join(siblingWt, "clash.txt"))).toBe(false);

      const attempt = await syncSiblingRepos(runtime, "alpha", primaryWt);
      expect(attempt?.ok).toBe(false);
      expect(JSON.stringify(attempt?.cause)).toContain("clash.txt");

      await recordAcceptedSyncDrop(runtime.store, {
        iteration: 1,
        slug: "alpha",
        merge,
        paths: ["clash.txt"],
        reason: "sibling deletion accepted",
        repo: "nope",
      });
      const retry = await syncSiblingRepos(runtime, "alpha", primaryWt);
      expect(retry?.ok).toBe(false);
      expect(JSON.stringify(retry?.cause)).toContain("clash.txt");

      await recordAcceptedSyncDrop(runtime.store, {
        iteration: 1,
        slug: "alpha",
        merge,
        paths: ["clash.txt"],
        reason: "sibling deletion accepted",
        repo: path.basename(sibling.dir),
      });
      expect(
        await syncSiblingRepos(runtime, "alpha", primaryWt),
      ).toBeUndefined();
    } finally {
      for (const p of projects) cleanupFlowRepo(p);
    }
  }, 180_000);
});
