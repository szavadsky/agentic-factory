import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  cutPreexisting,
  ensureCutBaseline,
} from "../../src/kernel/cut-gates.js";
import { isInfraCheck, newGateFailures } from "../../src/kernel/gates.js";
import {
  cleanupFlowRepo,
  goalCheckout,
  makeRuntime,
  setupFlowRepo,
  writeTask,
} from "./s2-helpers.js";
import {
  makeRepoSetRuntime,
  makeWorkspace,
} from "./multirepo-landing-helpers.js";
import {
  completeCheck,
  cutsFor,
  infraCheck,
  legacyCheck,
  seedCut,
} from "./gate-identity-replay-guards-helpers.js";
import { task } from "./helpers.js";
import {
  ensureTaskWorktree,
  taskTreeTuple,
} from "../../src/kernel/worktree.js";

describe("cut baseline recheck provenance", () => {
  it("rechecks the original tree instead of borrowing a different judged integration head", async () => {
    const { repo, goal } = setupFlowRepo({
      gateBaseline: true,
      gates: [{ id: "tests", command: "sh cut-check.sh" }],
    });
    try {
      repo.writeFile(
        "cut-check.sh",
        "echo 'error: original-line failure'\nexit 1\n",
      );
      repo.commit("cut gate fixture");
      const runtime = await makeRuntime(repo, goal, {});
      const file = task("alpha");
      await writeTask(runtime, file);
      const ensured = await ensureTaskWorktree(runtime, file);
      const cutTree = await taskTreeTuple(runtime, "alpha", ensured.path);
      await seedCut(runtime, [infraCheck("tests")], cutTree);

      const checkout = goalCheckout(repo, goal);
      fs.writeFileSync(path.join(checkout, "goal-moved.txt"), "goal\n");
      repo.git(["add", "goal-moved.txt"], { cwd: checkout });
      repo.git(["commit", "-m", "move goal head"], { cwd: checkout });
      const differentHeadTree = repo
        .git(["rev-parse", "HEAD^{tree}"], { cwd: checkout })
        .stdout.trim();
      expect(differentHeadTree).not.toBe(cutTree);
      const anchorCheck = completeCheck(
        "tests",
        "error: different-head failure",
      );
      await runtime.store.appendRecord(
        {
          iteration: 0,
          step: "checks",
          slug: "anchor",
          round: 1,
          actor: "script",
          startedAt: new Date(0).toISOString(),
        },
        { ok: false, checks: [anchorCheck], tree: differentHeadTree },
      );

      fs.writeFileSync(path.join(ensured.path, "task-moved.txt"), "task\n");
      repo.git(["add", "task-moved.txt"], { cwd: ensured.path });
      repo.git(["commit", "-m", "move task branch"], { cwd: ensured.path });

      const ensuredAgain = await ensureTaskWorktree(runtime, file);
      await ensureCutBaseline(runtime, file, ensuredAgain, {
        iteration: 1,
        round: 1,
      });
      const records = await runtime.store.listRecords();
      const cuts = cutsFor(records);
      expect(cuts).toHaveLength(2);
      expect(cuts[0]?.tree).toBe(cutTree);
      expect(cuts[0]?.reusedFrom).toBeUndefined();
      const originalCheck = (cuts[0]?.checks ?? []).find(
        (candidate) => candidate.name === "tests",
      );
      expect(originalCheck).toBeDefined();
      if (!isInfraCheck(originalCheck!)) {
        expect(originalCheck?.output ?? "").toContain(
          "error: original-line failure",
        );
      }
      expect(originalCheck?.output ?? "").not.toContain(
        "different-head failure",
      );

      const inherited = cutPreexisting(records, "alpha");
      if (!isInfraCheck(originalCheck!)) {
        expect(newGateFailures([originalCheck!], inherited)).toEqual([]);
        expect(
          newGateFailures([anchorCheck], inherited).map((check) => check.name),
        ).toEqual(["tests"]);
      }
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 240_000);

  it("rechecks multi-repo scratch with per-repo setup at the combined gate cwd", async () => {
    const workspace = makeWorkspace(
      2,
      [
        {
          id: "cut-tree",
          command: 'for f in */cut-check.sh; do sh "$f" || exit 1; done',
        },
      ],
      ["printf 'setup-ok\\n' > setup-done.txt"],
      { gateBaseline: true },
    );
    try {
      for (const [index, project] of workspace.projects.entries()) {
        project.writeFile("cut-marker.txt", `cut-${index}\n`);
        project.writeFile(
          "cut-check.sh",
          `d=$(dirname "$0")\ntest "$(cat "$d/cut-marker.txt")" = "cut-${index}" && test -f "$d/setup-done.txt"\n`,
        );
        project.commit("cut gate fixture");
      }
      const runtime = await makeRepoSetRuntime(
        workspace.projects,
        workspace.goal,
      );
      const file = task("alpha");
      await writeTask(runtime, file);
      const ensured = await ensureTaskWorktree(runtime, file);
      const cutTuple = await taskTreeTuple(runtime, "alpha", ensured.path);
      expect(cutTuple.split(":")).toHaveLength(2);
      await seedCut(runtime, [infraCheck("cut-tree")], cutTuple);

      for (const [index, entry] of (ensured.repos ?? []).entries()) {
        fs.writeFileSync(path.join(entry.path, "cut-marker.txt"), "moved\n");
        workspace.projects[index]!.git(["add", "cut-marker.txt"], {
          cwd: entry.path,
        });
        workspace.projects[index]!.git(["commit", "-m", "move task branch"], {
          cwd: entry.path,
        });
      }

      const ensuredAgain = await ensureTaskWorktree(runtime, file);
      await ensureCutBaseline(runtime, file, ensuredAgain, {
        iteration: 1,
        round: 1,
      });
      const cuts = cutsFor(await runtime.store.listRecords());
      expect(cuts).toHaveLength(2);
      expect(cuts[0]?.tree).toBe(cutTuple);
      expect(cuts[0]?.reusedFrom).toBeUndefined();
      const check = (cuts[0]?.checks ?? []).find(
        (candidate) => candidate.name === "cut-tree",
      );
      expect(check).toBeDefined();
      expect(isInfraCheck(check!)).toBe(false);
      expect(check?.ok).toBe(true);
    } finally {
      for (const project of workspace.projects) cleanupFlowRepo(project);
    }
  }, 240_000);
});

describe("tree-less cut record healing", () => {
  it("heals a tree-less cut record on the branch cut commit instead of reusing the current judged head", async () => {
    const { repo, goal } = setupFlowRepo({ gateBaseline: true, gates: [] });
    try {
      const runtime = await makeRuntime(repo, goal, {});
      const file = task("alpha");
      await writeTask(runtime, file);
      const ensured = await ensureTaskWorktree(runtime, file);
      const cutTree = await taskTreeTuple(runtime, "alpha", ensured.path);
      await seedCut(runtime, [infraCheck("unit")]);

      const anchorCheck = completeCheck("unit", "error: current-tree failure");
      const anchor = await runtime.store.appendRecord(
        {
          iteration: 0,
          step: "checks",
          slug: "anchor",
          round: 1,
          actor: "script",
          startedAt: new Date(0).toISOString(),
        },
        { ok: false, checks: [anchorCheck], tree: cutTree },
      );

      fs.writeFileSync(path.join(ensured.path, "task-moved.txt"), "task\n");
      repo.git(["add", "task-moved.txt"], { cwd: ensured.path });
      repo.git(["commit", "-m", "move task branch"], { cwd: ensured.path });

      const ensuredAgain = await ensureTaskWorktree(runtime, file);
      await ensureCutBaseline(runtime, file, ensuredAgain, {
        iteration: 1,
        round: 1,
      });
      const records = await runtime.store.listRecords();
      const cuts = cutsFor(records);
      expect(cuts).toHaveLength(2);
      expect(cuts[0]?.tree).toBe(cutTree);
      expect(cuts[0]?.reusedFrom).toBeUndefined();
      expect(cuts.some((cut) => cut.reusedFrom === anchor.seq)).toBe(false);
      expect(cuts[0]?.ok).toBe(true);
      expect(cuts[0]?.stop).toBeUndefined();
      expect(cuts[0]?.cause?.kind).toBe("note");
      expect(cuts[0]?.cause?.detail).toMatch(/no recorded tree/);
      expect(
        (cuts[0]?.checks ?? []).some((check) =>
          (check.output ?? "").includes("current-tree failure"),
        ),
      ).toBe(false);

      const inherited = cutPreexisting(records, "alpha");
      expect(
        newGateFailures([anchorCheck], inherited).map((check) => check.name),
      ).toEqual(["unit"]);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 240_000);

  it("heals a tree-less cut record on the branch cut commit after both task and goal moved", async () => {
    const { repo, goal } = setupFlowRepo({
      gateBaseline: true,
      gates: [{ id: "cut-tree", command: "sh cut-check.sh" }],
    });
    try {
      repo.writeFile("cut-marker.txt", "cut\n");
      repo.writeFile("cut-check.sh", 'test "$(cat cut-marker.txt)" = "cut"\n');
      repo.commit("cut gate fixture");
      const runtime = await makeRuntime(repo, goal, {});
      const file = task("alpha");
      await writeTask(runtime, file);
      const ensured = await ensureTaskWorktree(runtime, file);
      const cutTree = await taskTreeTuple(runtime, "alpha", ensured.path);
      await seedCut(runtime, [infraCheck("cut-tree")]);

      const checkout = goalCheckout(repo, goal);
      fs.writeFileSync(path.join(checkout, "cut-marker.txt"), "goal-moved\n");
      repo.git(["add", "cut-marker.txt"], { cwd: checkout });
      repo.git(["commit", "-m", "move goal head"], { cwd: checkout });

      fs.writeFileSync(
        path.join(ensured.path, "cut-marker.txt"),
        "task-moved\n",
      );
      repo.git(["add", "cut-marker.txt"], { cwd: ensured.path });
      repo.git(["commit", "-m", "move task branch"], { cwd: ensured.path });

      const ensuredAgain = await ensureTaskWorktree(runtime, file);
      await ensureCutBaseline(runtime, file, ensuredAgain, {
        iteration: 1,
        round: 1,
      });
      const records = await runtime.store.listRecords();
      const cuts = cutsFor(records);
      expect(cuts).toHaveLength(2);
      expect(cuts[0]?.tree).toBe(cutTree);
      expect(cuts[0]?.reusedFrom).toBeUndefined();
      expect(cuts[0]?.stop).toBeUndefined();
      expect(cuts[0]?.cause?.kind).toBe("note");
      expect(cuts[0]?.cause?.detail).toMatch(/no recorded tree/);
      const check = (cuts[0]?.checks ?? []).find(
        (candidate) => candidate.name === "cut-tree",
      );
      expect(check).toBeDefined();
      expect(isInfraCheck(check!)).toBe(false);
      expect(check?.ok).toBe(true);
      expect(cutPreexisting(records, "alpha").size).toBe(0);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 240_000);

  it("proceeds without a baseline when a tree-less cut record's branch has no common cut commit", async () => {
    const { repo, goal } = setupFlowRepo({ gateBaseline: true, gates: [] });
    try {
      const runtime = await makeRuntime(repo, goal, {});
      const file = task("alpha");
      await writeTask(runtime, file);
      const ensured = await ensureTaskWorktree(runtime, file);
      await seedCut(runtime, [infraCheck("unit")]);

      repo.git(["checkout", "--orphan", "alpha-orphan"], { cwd: ensured.path });
      fs.writeFileSync(path.join(ensured.path, "orphan.txt"), "orphan\n");
      repo.git(["add", "orphan.txt"], { cwd: ensured.path });
      repo.git(["commit", "-m", "orphan branch"], { cwd: ensured.path });
      repo.git(["branch", "-f", ensured.branch, "alpha-orphan"], {
        cwd: ensured.path,
      });
      repo.git(["checkout", ensured.branch], { cwd: ensured.path });

      const ensuredAgain = await ensureTaskWorktree(runtime, file);
      await ensureCutBaseline(runtime, file, ensuredAgain, {
        iteration: 1,
        round: 1,
      });
      let records = await runtime.store.listRecords();
      let cuts = cutsFor(records);
      expect(cuts).toHaveLength(2);
      expect(cuts[0]?.tree).toBeUndefined();
      expect(cuts[0]?.ok).toBe(true);
      expect(cuts[0]?.stop).toBeUndefined();
      expect(cuts[0]?.checks).toEqual([]);
      expect(cuts[0]?.cause?.kind).toBe("note");
      expect(cuts[0]?.cause?.detail).toMatch(/could not be resolved/);
      expect(cutPreexisting(records, "alpha").size).toBe(0);

      await ensureCutBaseline(runtime, file, ensuredAgain, {
        iteration: 2,
        round: 1,
      });
      records = await runtime.store.listRecords();
      cuts = cutsFor(records);
      expect(cuts).toHaveLength(2);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 240_000);

  it("proceeds without a baseline when a tree-less cut record's startPoint cannot be resolved", async () => {
    const { repo, goal } = setupFlowRepo({ gateBaseline: true, gates: [] });
    try {
      const runtime = await makeRuntime(repo, goal, {});
      const file = task("alpha");
      await writeTask(runtime, file);
      const ensured = await ensureTaskWorktree(runtime, file);
      await seedCut(runtime, [infraCheck("unit")]);

      fs.writeFileSync(path.join(ensured.path, "task-moved.txt"), "task\n");
      repo.git(["add", "task-moved.txt"], { cwd: ensured.path });
      repo.git(["commit", "-m", "move task branch"], { cwd: ensured.path });

      const missingStart = "0".repeat(40);
      const unresolvable = {
        ...ensured,
        startPoint: missingStart,
        repos: ensured.repos.map((entry) => ({
          ...entry,
          startPoint: missingStart,
        })),
      };
      await ensureCutBaseline(runtime, file, unresolvable, {
        iteration: 1,
        round: 1,
      });
      const records = await runtime.store.listRecords();
      const cuts = cutsFor(records);
      expect(cuts).toHaveLength(2);
      expect(cuts[0]?.tree).toBeUndefined();
      expect(cuts[0]?.ok).toBe(true);
      expect(cuts[0]?.stop).toBeUndefined();
      expect(cuts[0]?.checks).toEqual([]);
      expect(cuts[0]?.cause?.kind).toBe("note");
      expect(cuts[0]?.cause?.detail).toMatch(/could not be resolved/);
      expect(cutPreexisting(records, "alpha").size).toBe(0);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 240_000);

  it("rechecks a tree-less record in a pristine worktree under the current tree", async () => {
    const { repo, goal } = setupFlowRepo({
      gateBaseline: true,
      gates: [{ id: "cut-tree", command: "sh cut-check.sh" }],
    });
    try {
      repo.writeFile("cut-marker.txt", "cut\n");
      repo.writeFile("cut-check.sh", 'test "$(cat cut-marker.txt)" = "cut"\n');
      repo.commit("cut gate fixture");
      const runtime = await makeRuntime(repo, goal, {});
      const file = task("alpha");
      await writeTask(runtime, file);
      const ensured = await ensureTaskWorktree(runtime, file);
      const cutTree = await taskTreeTuple(runtime, "alpha", ensured.path);
      await seedCut(runtime, [
        legacyCheck("cut-tree", "error: partial cut red"),
      ]);

      const ensuredAgain = await ensureTaskWorktree(runtime, file);
      await ensureCutBaseline(runtime, file, ensuredAgain, {
        iteration: 1,
        round: 1,
      });
      const cuts = cutsFor(await runtime.store.listRecords());
      expect(cuts).toHaveLength(2);
      expect(cuts[0]?.tree).toBe(cutTree);
      expect(cuts[0]?.reusedFrom).toBeUndefined();
      expect(cuts[0]?.cause?.kind).toBe("note");
      expect(cuts[0]?.cause?.detail).toMatch(/no recorded tree/);
      const check = (cuts[0]?.checks ?? []).find(
        (candidate) => candidate.name === "cut-tree",
      );
      expect(check).toBeDefined();
      if (!isInfraCheck(check!)) expect(check?.ok).toBe(true);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 240_000);

  it("keeps the missing-provenance note across infra-failing healed cut retries", async () => {
    const { repo, goal } = setupFlowRepo({
      gateBaseline: true,
      gates: [{ id: "cut-tree", command: "exit 126" }],
    });
    try {
      repo.writeFile("cut-marker.txt", "cut\n");
      repo.writeFile("cut-check.sh", 'test "$(cat cut-marker.txt)" = "cut"\n');
      repo.commit("cut gate fixture");
      const runtime = await makeRuntime(repo, goal, {});
      const file = task("alpha");
      await writeTask(runtime, file);
      const ensured = await ensureTaskWorktree(runtime, file);
      const cutTree = await taskTreeTuple(runtime, "alpha", ensured.path);
      await seedCut(runtime, [infraCheck("cut-tree")]);

      fs.writeFileSync(
        path.join(ensured.path, "cut-marker.txt"),
        "task-moved\n",
      );
      repo.git(["add", "cut-marker.txt"], { cwd: ensured.path });
      repo.git(["commit", "-m", "move task branch"], { cwd: ensured.path });

      const ensuredAgain = await ensureTaskWorktree(runtime, file);
      runtime.configs.repo.setup = ["false"];
      await expect(
        ensureCutBaseline(runtime, file, ensuredAgain, {
          iteration: 1,
          round: 1,
        }),
      ).rejects.toThrow(/cut recheck setup failed/);
      let cuts = cutsFor(await runtime.store.listRecords());
      expect(cuts).toHaveLength(2);
      expect(cuts[0]?.tree).toBeUndefined();
      expect(cuts[0]?.stop?.kind).toBe("infra");

      runtime.configs.repo.setup = [];
      await ensureCutBaseline(runtime, file, ensuredAgain, {
        iteration: 2,
        round: 1,
      });
      cuts = cutsFor(await runtime.store.listRecords());
      expect(cuts).toHaveLength(3);
      expect(cuts[0]?.tree).toBe(cutTree);
      expect(cuts[0]?.cause?.kind).toBe("note");
      expect((cuts[0]?.checks ?? []).some(isInfraCheck)).toBe(true);

      runtime.configs.repo.gates[0]!.command = "sh cut-check.sh";
      await ensureCutBaseline(runtime, file, ensuredAgain, {
        iteration: 3,
        round: 1,
      });
      cuts = cutsFor(await runtime.store.listRecords());
      expect(cuts).toHaveLength(4);
      expect(cuts[0]?.tree).toBe(cutTree);
      expect(cuts[0]?.reusedFrom).toBeUndefined();
      expect(cuts[0]?.stop).toBeUndefined();
      expect(cuts[0]?.cause?.kind).toBe("note");
      expect(cuts[0]?.cause?.detail).toMatch(/no recorded tree/);
      const check = (cuts[0]?.checks ?? []).find(
        (candidate) => candidate.name === "cut-tree",
      );
      expect(check).toBeDefined();
      expect(isInfraCheck(check!)).toBe(false);
      expect(check?.ok).toBe(true);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 240_000);
});
