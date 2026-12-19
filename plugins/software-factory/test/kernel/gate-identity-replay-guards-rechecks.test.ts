import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { ensureCutBaseline } from "../../src/kernel/cut-gates.js";
import {
  isIncompleteGateEvidence,
  isInfraCheck,
} from "../../src/kernel/gates.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  setupFlowRepo,
  writeTask,
} from "./s2-helpers.js";
import {
  cutsFor,
  infraCheck,
  seedCut,
} from "./gate-identity-replay-guards-helpers.js";
import { task } from "./helpers.js";
import {
  ensureTaskWorktree,
  taskTreeTuple,
} from "../../src/kernel/worktree.js";

describe("cut baseline evidence rechecks", () => {
  it("rechecks an infra cut record instead of keeping the host stop as final evidence", async () => {
    const { repo, goal } = setupFlowRepo({ gateBaseline: true, gates: [] });
    try {
      const runtime = await makeRuntime(repo, goal, {});
      const file = task("alpha");
      await writeTask(runtime, file);
      const ensured = await ensureTaskWorktree(runtime, file);
      const cutTree = await taskTreeTuple(runtime, "alpha", ensured.path);
      await runtime.store.appendRecord(
        {
          iteration: 0,
          step: "cut-gates",
          slug: "alpha",
          round: 1,
          actor: "script",
          startedAt: new Date(0).toISOString(),
        },
        { ok: false, checks: [infraCheck("unit")], tree: cutTree },
      );
      await ensureCutBaseline(runtime, file, ensured, {
        iteration: 1,
        round: 1,
      });
      const cuts = (await runtime.store.listRecords())
        .filter(
          (record) => record.slug === "alpha" && record.step === "cut-gates",
        )
        .sort((a, b) => b.seq - a.seq);
      expect(cuts).toHaveLength(2);
      expect(cuts[0]?.tree).toBe(cutTree);
      expect(cuts[0]?.reusedFrom).toBeUndefined();
      expect(cuts[0]?.ok).toBe(true);
      const checks = cuts[0]?.checks ?? [];
      expect(checks.some(isInfraCheck)).toBe(false);
      expect(checks.some(isIncompleteGateEvidence)).toBe(false);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 240_000);

  it("keeps the original tuple when an infra recheck ends infra again, then recovers", async () => {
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
      await seedCut(runtime, [infraCheck("cut-tree")], cutTree);

      fs.writeFileSync(path.join(ensured.path, "cut-marker.txt"), "moved\n");
      repo.git(["add", "cut-marker.txt"], { cwd: ensured.path });
      repo.git(["commit", "-m", "move task branch"], { cwd: ensured.path });

      const ensuredAgain = await ensureTaskWorktree(runtime, file);
      await ensureCutBaseline(runtime, file, ensuredAgain, {
        iteration: 1,
        round: 1,
      });
      let cuts = cutsFor(await runtime.store.listRecords());
      expect(cuts).toHaveLength(2);
      expect(cuts[0]?.tree).toBe(cutTree);
      expect(cuts[0]?.reusedFrom).toBeUndefined();
      expect((cuts[0]?.checks ?? []).some(isInfraCheck)).toBe(true);

      runtime.configs.repo.gates[0]!.command = "sh cut-check.sh";

      await ensureCutBaseline(runtime, file, ensuredAgain, {
        iteration: 2,
        round: 1,
      });
      cuts = cutsFor(await runtime.store.listRecords());
      expect(cuts).toHaveLength(3);
      expect(cuts[0]?.tree).toBe(cutTree);
      expect(cuts[0]?.reusedFrom).toBeUndefined();
      const check = (cuts[0]?.checks ?? []).find(
        (candidate) => candidate.name === "cut-tree",
      );
      expect(check).toBeDefined();
      expect((cuts[0]?.checks ?? []).some(isIncompleteGateEvidence)).toBe(
        false,
      );
      if (!isInfraCheck(check!)) expect(check?.ok).toBe(true);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 240_000);

  it("preserves the original tuple across a failed scratch setup and rechecks it after", async () => {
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
      await seedCut(runtime, [infraCheck("cut-tree")], cutTree);

      fs.writeFileSync(path.join(ensured.path, "cut-marker.txt"), "moved\n");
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
      expect(cuts[0]?.tree).toBe(cutTree);
      expect(cuts[0]?.reusedFrom).toBeUndefined();
      expect(cuts[0]?.stop?.kind).toBe("infra");

      runtime.configs.repo.setup = [];
      await ensureCutBaseline(runtime, file, ensuredAgain, {
        iteration: 2,
        round: 1,
      });
      cuts = cutsFor(await runtime.store.listRecords());
      expect(cuts).toHaveLength(3);
      expect(cuts[0]?.tree).toBe(cutTree);
      expect(cuts[0]?.reusedFrom).toBeUndefined();
      const check = (cuts[0]?.checks ?? []).find(
        (candidate) => candidate.name === "cut-tree",
      );
      expect(check).toBeDefined();
      expect((cuts[0]?.checks ?? []).some(isIncompleteGateEvidence)).toBe(
        false,
      );
      if (!isInfraCheck(check!)) expect(check?.ok).toBe(true);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 240_000);
});
