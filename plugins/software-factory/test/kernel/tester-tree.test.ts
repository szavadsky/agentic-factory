/** The tester's scratch tree across every repo. */
import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { commitTree } from "../../src/kernel/baseline-reuse.js";
import { gateDefinition } from "../../src/kernel/gate-definition.js";
import { judgedGates } from "../../src/kernel/gate-tree.js";
import { scriptMeta } from "../../src/kernel/record.js";
import { startTester } from "../../src/kernel/tester.js";
import { prepareTesterTree } from "../../src/kernel/tester-tree.js";
import {
  repoTaskWorktreePath,
  taskWorktreesRoot,
  testerScratchPath,
  testerScratchRoot,
} from "../../src/kernel/worktree.js";
import {
  commitOnBranch,
  headOf,
  makeRepoSetRuntime,
  makeWorkspace,
  treeOf,
} from "./multirepo-landing-helpers.js";
import { cleanupFlowRepo, makeRuntime, setupFlowRepo } from "./s2-helpers.js";

describe("tester-tree", () => {
  it("holds every repo at its integration head in the mirrored layout", async () => {
    const { projects, goal } = makeWorkspace(2, [
      { id: "slow", command: "true", tier: "slow" },
    ]);
    const app = projects[0]!;
    try {
      const runtime = await makeRepoSetRuntime(projects, goal);
      for (const repo of projects) {
        const has = repo.git(
          ["rev-parse", "--verify", "--quiet", runtime.paths.integrationBranch],
          { allowFail: true },
        ).code;
        if (has !== 0) repo.createBranch(runtime.paths.integrationBranch);
      }
      const scratch = testerScratchRoot(runtime);
      const prepared = await prepareTesterTree(runtime, scratch);
      expect(prepared.dirs).toHaveLength(2);
      expect(new Set(prepared.dirs).size).toBe(2);
      for (const [index, paths] of runtime.repoPaths.entries()) {
        expect(prepared.dirs[index]).toBe(
          testerScratchPath(runtime, paths, scratch),
        );
        // Gate cwd is the combined parent; each repo mirrors under it.
        expect(prepared.dirs[index]!.startsWith(`${scratch}${path.sep}`)).toBe(
          true,
        );
        // Same workspace-relative path as a task tree.
        expect(path.relative(scratch, prepared.dirs[index]!)).toBe(
          path.relative(
            taskWorktreesRoot(runtime, "x"),
            repoTaskWorktreePath(runtime, "x", paths),
          ),
        );
        const head = headOf(projects[index]!, runtime.paths.integrationBranch);
        expect(
          projects[index]!.git(["rev-parse", "HEAD"], {
            cwd: prepared.dirs[index]!,
          }).stdout.trim(),
        ).toBe(head);
      }
      expect(prepared.head).toBe(headOf(app, runtime.paths.integrationBranch));
      expect(prepared.tree).toBe(
        `${treeOf(projects[0]!, runtime.paths.integrationBranch)}:${treeOf(projects[1]!, runtime.paths.integrationBranch)}`,
      );
    } finally {
      for (const repo of projects) cleanupFlowRepo(repo);
    }
  });

  it("changes the reuse key on a sibling-only commit and forces a re-run", async () => {
    const { projects, goal } = makeWorkspace(2, [
      { id: "slow", command: "true", tier: "slow" },
    ]);
    try {
      const runtime = await makeRepoSetRuntime(projects, goal);
      for (const repo of projects) {
        const has = repo.git(
          ["rev-parse", "--verify", "--quiet", runtime.paths.integrationBranch],
          { allowFail: true },
        ).code;
        if (has !== 0) repo.createBranch(runtime.paths.integrationBranch);
      }
      const scratch = testerScratchRoot(runtime);
      const slowGate = { id: "slow", command: "true", tier: "slow" as const };
      const first = await prepareTesterTree(runtime, scratch);
      await runtime.store.appendRecord(scriptMeta(0, "tester"), {
        ok: true,
        checks: [
          {
            name: "slow",
            ok: true,
            summary: "green",
            output: "",
            fingerprint: "",
            details: { gateDefinition: gateDefinition(slowGate) },
          },
        ],
        tree: first.tree,
      });
      const records = await runtime.store.listRecords();
      expect(
        judgedGates([slowGate], records, first.tree, { reuse: "green" }).map(
          (entry) => entry.tree,
        ),
      ).toEqual([first.tree]);
      commitOnBranch(
        projects[1]!,
        runtime.paths.integrationBranch,
        "sibling.txt",
        "v2\n",
        "sibling change",
      );
      const second = await prepareTesterTree(runtime, scratch);
      expect(second.head).toBe(first.head);
      expect(second.tree).not.toBe(first.tree);
      expect(
        judgedGates(
          [slowGate],
          await runtime.store.listRecords(),
          second.tree,
          { reuse: "green" },
        ),
      ).toEqual([]);
      expect(
        projects[1]!
          .git(["rev-parse", "HEAD"], { cwd: second.dirs[1]! })
          .stdout.trim(),
      ).toBe(headOf(projects[1]!, runtime.paths.integrationBranch));
    } finally {
      for (const repo of projects) cleanupFlowRepo(repo);
    }
  });

  it("keeps the single-repo layout and key byte-identical", async () => {
    const { repo, goal } = setupFlowRepo({
      gates: [{ id: "slow", command: "true", tier: "slow" }],
    });
    try {
      const runtime = await makeRuntime(repo, goal, {});
      const scratch = testerScratchRoot(runtime);
      const legacy = path.join(
        path.dirname(runtime.paths.goalCheckout),
        `${path.basename(runtime.store.goalDir)}-tester`,
      );
      expect(scratch).toBe(legacy);
      const prepared = await prepareTesterTree(runtime, scratch);
      expect(prepared.dirs).toEqual([scratch]);
      expect(prepared.head).toBe(headOf(repo, runtime.paths.integrationBranch));
      expect(prepared.tree).toBe(
        await commitTree(runtime.paths.repoRoot, prepared.head),
      );
      expect(prepared.tree.includes(":")).toBe(false);
      expect(
        repo
          .git(["rev-parse", "HEAD"], { cwd: prepared.dirs[0]! })
          .stdout.trim(),
      ).toBe(prepared.head);
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("treats an empty sibling list as a single repo", async () => {
    const { repo, goal } = setupFlowRepo({
      gates: [{ id: "slow", command: "true", tier: "slow" }],
    });
    try {
      const runtime = await makeRuntime(repo, goal, {});
      const scratch = testerScratchRoot(runtime);
      const prepared = await prepareTesterTree(
        { ...runtime, repoPaths: [] },
        scratch,
      );
      expect(prepared.dirs).toEqual([scratch]);
      expect(prepared.head).toBe(headOf(repo, runtime.paths.integrationBranch));
      expect(prepared.tree).toBe(
        await commitTree(runtime.paths.repoRoot, prepared.head),
      );
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("fails on a sibling setup failure like a primary one", async () => {
    const { projects, goal } = makeWorkspace(2, [
      { id: "slow", command: "true", tier: "slow" },
    ]);
    try {
      const runtime = await makeRepoSetRuntime(projects, goal);
      for (const repo of projects) {
        const has = repo.git(
          ["rev-parse", "--verify", "--quiet", runtime.paths.integrationBranch],
          { allowFail: true },
        ).code;
        if (has !== 0) repo.createBranch(runtime.paths.integrationBranch);
      }
      commitOnBranch(
        projects[0]!,
        runtime.paths.integrationBranch,
        "primary-only.txt",
        "primary\n",
        "primary marker",
      );
      runtime.configs.repo.setup = ["test -f primary-only.txt"];
      const tester = await startTester(runtime, "steer");
      expect(tester).toBeDefined();
      const deadline = Date.now() + 30_000;
      while (true) {
        const done = (await runtime.store.listRecords()).some(
          (candidate) =>
            candidate.step === "tester" &&
            candidate.actor === "script" &&
            candidate.endedAt,
        );
        if (done) break;
        if (Date.now() > deadline) throw new Error("tester never finished");
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      await tester!.stop();
      const record = (await runtime.store.listRecords()).find(
        (candidate) =>
          candidate.step === "tester" && candidate.actor === "script",
      );
      expect(record?.ok).toBe(false);
      expect(record?.cause?.kind).toBe("error");
      // The primary would have passed; the sibling failed the run.
      const scratch = testerScratchRoot(runtime);
      expect(
        fs.existsSync(
          path.join(
            testerScratchPath(runtime, runtime.repoPaths[0]!, scratch),
            "primary-only.txt",
          ),
        ),
      ).toBe(true);
      expect(
        fs.existsSync(
          path.join(
            testerScratchPath(runtime, runtime.repoPaths[1]!, scratch),
            "primary-only.txt",
          ),
        ),
      ).toBe(false);
    } finally {
      for (const repo of projects) cleanupFlowRepo(repo);
    }
  });

  it("runs slow gates from the combined parent", async () => {
    const { projects, goal } = makeWorkspace(2, [
      { id: "slow", command: "true", tier: "slow" },
    ]);
    try {
      const runtime = await makeRepoSetRuntime(projects, goal);
      for (const repo of projects) {
        const has = repo.git(
          ["rev-parse", "--verify", "--quiet", runtime.paths.integrationBranch],
          { allowFail: true },
        ).code;
        if (has !== 0) repo.createBranch(runtime.paths.integrationBranch);
      }
      commitOnBranch(
        projects[0]!,
        runtime.paths.integrationBranch,
        "combined-parent-marker.txt",
        "marker\n",
        "marker",
      );
      const scratch = testerScratchRoot(runtime);
      const primaryRel = path.relative(
        scratch,
        testerScratchPath(runtime, runtime.paths, scratch),
      );
      runtime.configs.repo.gates = [
        {
          id: "slow",
          command: `test -f ${primaryRel}/combined-parent-marker.txt`,
          tier: "slow",
        },
      ];
      const tester = await startTester(runtime, "steer");
      expect(tester).toBeDefined();
      const deadline = Date.now() + 30_000;
      while (true) {
        const done = (await runtime.store.listRecords()).some(
          (candidate) =>
            candidate.step === "tester" &&
            candidate.actor === "script" &&
            candidate.endedAt,
        );
        if (done) break;
        if (Date.now() > deadline) throw new Error("tester never finished");
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      await tester!.stop();
      const record = (await runtime.store.listRecords()).find(
        (candidate) =>
          candidate.step === "tester" && candidate.actor === "script",
      );
      expect(record?.ok).toBe(true);
      const slowCheck = (record?.checks ?? []).find(
        (candidate: { name: string }) => candidate.name === "slow",
      );
      expect(slowCheck?.ok).toBe(true);
      expect(
        fs.existsSync(
          path.join(scratch, primaryRel, "combined-parent-marker.txt"),
        ),
      ).toBe(true);
    } finally {
      for (const repo of projects) cleanupFlowRepo(repo);
    }
  });
});
