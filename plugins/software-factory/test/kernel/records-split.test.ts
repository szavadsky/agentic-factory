import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import type { SessionRef } from "../../src/harness/types.js";
import {
  loadConfigs,
  repositoryId,
  resolveGoalPaths,
  resolveRoots,
} from "../../src/kernel/config.js";
import { createArtifactStore } from "../../src/kernel/store-backend.js";
import { createTmpRepo } from "../helpers/tmp-repo.js";
import {
  cleanup,
  type E2EGoal,
  expectLaunch,
  makeGoal,
  writePlan,
} from "./e2e-helpers.js";
import { whenTurn } from "./s2-helpers.js";
import { outcome } from "./test-env.js";

const PLAN = `# Milestone 1 — files

## alpha
Create alpha.txt.
Done when: alpha.txt exists.
`;

const ALPHA = `---
slug: alpha
title: Create alpha
kind: task
flow: implement-review
deps: []
scope: [alpha.txt]
source: Milestone 1 / alpha
---

Create alpha.txt.

Done when: alpha.txt exists.
`;

const SESSION: SessionRef = {
  harness: "fake",
  id: "session-alpha",
  cwd: "/tmp/checkout",
  model: { id: "fake-impl" },
  lastRequestStartedAt: "2026-01-02T03:04:05.000Z",
  retentionTier: "short",
  compacted: false,
};

/** The record directories a records root holds, sorted. */
function recordDirs(recordsDir: string): string[] {
  if (!fs.existsSync(recordsDir)) return [];
  return fs
    .readdirSync(recordsDir)
    .filter((name) => /^\d{5}-/.test(name))
    .sort();
}

/** Seeds one closed merge at the pre-split `<goal>/records` location. */
function seedLegacyRecords(goalDir: string): void {
  const dir = path.join(goalDir, "records", "00001-i1-alpha-merge-r1");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "started.yaml"),
    [
      "seq: 1",
      "iteration: 1",
      "slug: alpha",
      "step: merge",
      "round: 1",
      "actor: script",
      "startedAt: 2026-01-02T03:04:05.000Z",
      "",
    ].join("\n"),
  );
  fs.writeFileSync(
    path.join(dir, "end.yaml"),
    ["ok: true", "endedAt: 2026-01-02T03:04:06.000Z", ""].join("\n"),
  );
  const logs = path.join(goalDir, "logs");
  fs.mkdirSync(logs, { recursive: true });
  fs.writeFileSync(path.join(logs, "run-legacy.log"), "legacy line\n");
}

/** Seeds a pre-split iteration baseline that still carries PM session handles. */
function seedLegacySession(goalDir: string): void {
  const dir = path.join(goalDir, "iterations", "1");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "plan-bullets.json"),
    `${JSON.stringify(
      {
        plans: { "plan.md": { alpha: "## alpha\nCreate alpha.txt." } },
        texts: { "plan.md": PLAN },
        session: SESSION,
        sessions: { "": SESSION },
      },
      null,
      2,
    )}\n`,
  );
}

function doneArchitect(harness: FakeHarness, seen: { turns: number }): void {
  harness.script(
    (req, ctx) => {
      seen.turns += 1;
      ctx.writeOutcome(outcome({ summary: "goal met", decision: "done" }));
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: "architect" }) },
  );
}

async function keepsRecordsOutOfGoalTree(): Promise<void> {
  const goal = makeGoal();
  try {
    writePlan(goal.goalDir, PLAN);
    const seen = { turns: 0 };
    const harness = new FakeHarness({ id: "fake" });
    doneArchitect(harness, seen);
    await expectLaunch(0, goal.repo, harness);

    expect(fs.existsSync(path.join(goal.goalDir, "records"))).toBe(false);
    expect(fs.existsSync(path.join(goal.goalDir, "logs"))).toBe(false);
    expect(recordDirs(goal.recordsDir).length).toBeGreaterThan(0);
    expect(fs.existsSync(path.join(goal.recordsDir, "logs"))).toBe(true);
    expect(fs.existsSync(path.join(goal.recordsDir, "goal.yaml"))).toBe(true);
    const status = JSON.parse(
      fs.readFileSync(path.join(goal.goalDir, "status.json"), "utf8"),
    ) as { runLog?: string };
    expect(status.runLog?.startsWith(goal.recordsDir)).toBe(true);
  } finally {
    cleanup(goal);
  }
}

/** The migrated i1 record tree every assertion after the launch reads. */
function expectMigratedTree(goal: E2EGoal): void {
  expect(fs.existsSync(path.join(goal.goalDir, "records"))).toBe(false);
  expect(fs.existsSync(path.join(goal.goalDir, "logs"))).toBe(false);
  expect(
    fs.readFileSync(path.join(goal.recordsDir, "logs/run-legacy.log"), "utf8"),
  ).toBe("legacy line\n");
  const dirs = recordDirs(goal.recordsDir);
  expect(dirs).toContain("00001-i1-alpha-merge-r1");
  expect(new Set(dirs).size).toBe(dirs.length);
}

/** Session handles moved from the iteration file to the records root. */
function expectSessionMoved(goal: E2EGoal): void {
  const iterationFile = fs.readFileSync(
    path.join(goal.goalDir, "iterations/1/plan-bullets.json"),
    "utf8",
  );
  expect(iterationFile).not.toContain("session-alpha");
  const sessions = JSON.parse(
    fs.readFileSync(path.join(goal.recordsDir, "plan-sessions/1.json"), "utf8"),
  ) as { session?: SessionRef };
  expect(sessions.session?.id).toBe("session-alpha");
}

async function migratesPreSplitGoal(): Promise<void> {
  const goal = makeGoal();
  try {
    writePlan(goal.goalDir, PLAN);
    fs.mkdirSync(goal.tasksDir, { recursive: true });
    fs.writeFileSync(path.join(goal.tasksDir, "alpha.md"), ALPHA, "utf8");
    seedLegacyRecords(goal.goalDir);
    seedLegacySession(goal.goalDir);

    const seen = { turns: 0 };
    const harness = new FakeHarness({ id: "fake" });
    doneArchitect(harness, seen);
    await expectLaunch(0, goal.repo, harness);

    expectMigratedTree(goal);
    // The relaunch continued from the migrated i1 records: it ran the
    // boundary, not a fresh implementation of the merged task.
    expect(seen.turns).toBe(1);
    expectSessionMoved(goal);
  } finally {
    cleanup(goal);
  }
}

/** Leaves the target half-migrated, as a crash after the copy but before the source removal. */
function seedHalfMigration(goal: E2EGoal): string {
  const paths = resolveGoalPaths(
    loadConfigs(goal.repo.dir),
    goal.repo.dir,
    "demo",
  );
  writePlan(goal.goalDir, PLAN);
  seedLegacyRecords(goal.goalDir);
  const migrated = path.join(paths.recordsDir, "00001-i1-alpha-merge-r1");
  fs.mkdirSync(migrated, { recursive: true });
  fs.writeFileSync(
    path.join(migrated, "started.yaml"),
    "seq: 1\niteration: 1\nslug: alpha\nstep: merge\nround: 1\nactor: script\nstartedAt: 2026-01-02T03:04:05.000Z\n",
  );
  return paths.recordsDir;
}

async function rerunsHalfFinishedMigration(): Promise<void> {
  const goal = makeGoal();
  try {
    const recordsDir = seedHalfMigration(goal);
    const store = createArtifactStore(
      resolveGoalPaths(loadConfigs(goal.repo.dir), goal.repo.dir, "demo"),
      {},
    );
    await store.ensureLayout();
    // A second open sees the migrated tree and does nothing more.
    await store.ensureLayout();

    expect(recordDirs(recordsDir)).toEqual(["00001-i1-alpha-merge-r1"]);
    expect(
      fs.existsSync(path.join(recordsDir, "00001-i1-alpha-merge-r1/end.yaml")),
    ).toBe(true);
    expect(fs.existsSync(path.join(goal.goalDir, "records"))).toBe(false);
  } finally {
    cleanup(goal);
  }
}

function configWith(
  runYaml: string,
  repoYaml = "",
): ReturnType<typeof createTmpRepo> {
  const repo = createTmpRepo();
  repo.writeFile(
    ".factory/repo.yaml",
    `baseBranch: main\nartifactRoot: .factory/artifacts\nrequireGates: false\n${repoYaml}`,
  );
  repo.writeFile(".factory/run.yaml", runYaml);
  repo.commit("factory config");
  return repo;
}

function defaultsOutsideTheRepository(): void {
  const repo = configWith("aliases: {}\nworktreeRoot: ../wt\n");
  try {
    const roots = resolveRoots(loadConfigs(repo.dir), repo.dir);
    const worktreeRoot = path.join(
      path.resolve(repo.dir, "../wt"),
      repositoryId(repo.dir),
    );
    expect(roots.recordsRoot).toBe(path.join(worktreeRoot, ".records"));
    expect(
      resolveGoalPaths(loadConfigs(repo.dir), repo.dir, "demo").recordsDir,
    ).toBe(path.join(worktreeRoot, ".records", "demo"));
  } finally {
    repo.cleanup();
  }
}

function appendsTheRepositoryId(): void {
  const repo = configWith("aliases: {}\nrecords: { dir: ../recs }\n");
  try {
    const configs = loadConfigs(repo.dir);
    const recordsRoot = path.join(
      path.resolve(repo.dir, "../recs"),
      repositoryId(repo.dir),
    );
    expect(resolveRoots(configs, repo.dir).recordsRoot).toBe(recordsRoot);
    expect(resolveGoalPaths(configs, repo.dir, "demo").recordsDir).toBe(
      path.join(recordsRoot, "demo"),
    );
  } finally {
    repo.cleanup();
  }
}

function refusesInsideRepository(): void {
  const repo = configWith("aliases: {}\nrecords: { dir: . }\n");
  try {
    expect(() =>
      resolveGoalPaths(loadConfigs(repo.dir), repo.dir, "demo"),
    ).toThrow(/outside the repository/);
  } finally {
    repo.cleanup();
  }
}

function refusesInsideArtifactTree(): void {
  const repo = configWith(
    "aliases: {}\nrecords: { dir: ../store }\n",
    "artifacts: { backend: git-repo, root: ../store }\n",
  );
  try {
    expect(() =>
      resolveGoalPaths(loadConfigs(repo.dir), repo.dir, "demo"),
    ).toThrow(/outside the goal and artifact trees/);
  } finally {
    repo.cleanup();
  }
}

describe("kernel records split", () => {
  it(
    "keeps a launch's records and logs out of the goal tree",
    keepsRecordsOutOfGoalTree,
    120_000,
  );
  it(
    "migrates a pre-split i1 goal idempotently and resumes from its records",
    migratesPreSplitGoal,
    120_000,
  );
  it(
    "re-runs a half-finished migration without duplicating or losing a record",
    rerunsHalfFinishedMigration,
    60_000,
  );
});

describe("records root resolution", () => {
  it(
    "defaults outside the repository under the worktree root",
    defaultsOutsideTheRepository,
  );
  it("appends the repository id to a configured root", appendsTheRepositoryId);
  it("refuses a records root inside the repository", refusesInsideRepository);
  it(
    "refuses a records root inside the artifact tree",
    refusesInsideArtifactTree,
  );
});
