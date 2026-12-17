import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import type { CheckResult } from "../../src/core/checks/types.js";
import { gateConcernIdentity } from "../../src/kernel/concern-dispositions.js";
import {
  cutPreexisting,
  ensureCutBaseline,
} from "../../src/kernel/cut-gates.js";
import { consultCheckReds } from "../../src/kernel/dev-cicd-ledger.js";
import { filterSeparateHoldConcerns } from "../../src/kernel/gate-identity-ledger-queries.js";
import {
  ledgerCheckIdentities,
  ledgerPreexistingKey,
} from "../../src/kernel/gate-identity-ledger-identities.js";
import { writeGateLedger } from "../../src/kernel/gate-identity-ledger-store.js";
import {
  gateFailureIdentities,
  gateFlakeTests,
  isIncompleteGateEvidence,
  isInfraCheck,
  newGateFailures,
  UNIDENTIFIED_GATE_FAILURE,
} from "../../src/kernel/gates.js";
import { flakeFlipIdentities } from "../../src/kernel/infra-verdict.js";
import { judgedChecks } from "../../src/kernel/integrate/merge.js";
import { mergeGateFailures } from "../../src/kernel/integrate/merge-gates.js";
import { judgeGoalHead } from "../../src/kernel/integrate/goal-head.js";
import {
  cleanupFlowRepo,
  goalCheckout,
  makeRuntime,
  setupFlowRepo,
  writeTask,
} from "./s2-helpers.js";
import { makeRuntime as makeStoreRuntime } from "./flaky-quarantine-setup.js";
import {
  makeRepoSetRuntime,
  makeWorkspace,
} from "./multirepo-landing-helpers.js";
import type { KernelRuntime } from "../../src/kernel/types.js";
import { script, task } from "./helpers.js";
import { makeTmp } from "../helpers/tmp.js";
import { createTmpRepo } from "../helpers/tmp-repo.js";
import {
  ensureTaskWorktree,
  taskTreeTuple,
} from "../../src/kernel/worktree.js";

function legacyCheck(
  name: string,
  output: string,
  root = "/old/root",
): CheckResult {
  return {
    name,
    ok: false,
    summary: "exit 1",
    output,
    fingerprint: name,
    details: { roots: [root] },
  };
}

function completeCheck(
  name: string,
  output: string,
  root = "/run",
): CheckResult {
  return {
    name,
    ok: false,
    summary: "exit 1",
    output,
    fingerprint: name,
    details: { roots: [root], findingSource: "log" },
  };
}

function infraCheck(name: string): CheckResult {
  return {
    name,
    ok: false,
    summary: "exit 126",
    output: "",
    fingerprint: name,
    details: { roots: ["/run"], kind: "infra", cause: "exit 126" },
  };
}

function tailIdentitySet(check: CheckResult): Set<string> {
  return new Set([
    ...gateFailureIdentities(check),
    ...ledgerCheckIdentities(check).map((id) =>
      ledgerPreexistingKey(id.gate, id.fingerprint),
    ),
  ]);
}

function cutsFor<T extends { slug?: unknown; step?: unknown; seq: number }>(
  records: readonly T[],
): T[] {
  return records
    .filter((record) => record.slug === "alpha" && record.step === "cut-gates")
    .sort((a, b) => b.seq - a.seq);
}

async function seedCut(
  runtime: KernelRuntime,
  checks: CheckResult[],
  tree?: string,
) {
  return runtime.store.appendRecord(
    {
      iteration: 0,
      step: "cut-gates",
      slug: "alpha",
      round: 1,
      actor: "script",
      startedAt: new Date(0).toISOString(),
    },
    {
      ok: false,
      checks,
      ...(tree !== undefined ? { tree } : {}),
    },
  );
}

describe("incomplete evidence guards at comparison callers", () => {
  it("routes an incomplete dev CI/CD red fresh instead of matching partial lines", async () => {
    const root = makeTmp("gate-replay-cicd-");
    try {
      const runtime = makeStoreRuntime(
        root,
        path.join(root, "goal"),
        path.join(root, "records"),
      );
      await runtime.store.ensureLayout();
      const incomplete = legacyCheck("tests", "error: partial failure");
      await expect(consultCheckReds(runtime, [incomplete], 1)).resolves.toEqual(
        [
          {
            gate: "tests",
            fingerprint: UNIDENTIFIED_GATE_FAILURE,
            unstructured: true,
            label: UNIDENTIFIED_GATE_FAILURE,
          },
        ],
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps a tester concern open when its matching red check is incomplete", async () => {
    const root = makeTmp("gate-replay-hold-");
    try {
      const runtime = makeStoreRuntime(
        root,
        path.join(root, "goal"),
        path.join(root, "records"),
      );
      await runtime.store.ensureLayout();
      const incomplete = legacyCheck("unit", "error: partial tail");
      const partial = ledgerCheckIdentities(incomplete)[0]!;
      await writeGateLedger(runtime.store, {
        version: 1,
        entries: [
          {
            gate: partial.gate,
            fingerprint: partial.fingerprint,
            state: "resolved",
            owner: { kind: "concern", id: "owner-1" },
            firstSeenAt: "2026-01-01T00:00:00.000Z",
            lastSeenAt: "2026-01-01T00:00:00.000Z",
            routeCount: 1,
            seenCount: 1,
          },
        ],
      });
      const concern = {
        kind: "risk" as const,
        calibration: "architect" as const,
        text: "slow gate unit is red",
        evidence: "unit",
      };
      const record = script(1, {
        step: "tester",
        slug: "alpha",
        ok: false,
        checks: [incomplete],
        outcome: {
          status: "done",
          summary: "slow gate unit is red",
          concerns: [concern],
          forward: [],
        },
      });
      const concernId = gateConcernIdentity("unit", UNIDENTIFIED_GATE_FAILURE);
      await expect(
        filterSeparateHoldConcerns(runtime.store, [concernId], {
          records: [record],
          tasks: [],
          holds: [],
        }),
      ).resolves.toEqual([concernId]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("records no flip identities and an unidentified flake test for incomplete evidence", () => {
    const incomplete = legacyCheck("tests", "error: partial failure");
    expect(gateFlakeTests(incomplete)).toEqual([UNIDENTIFIED_GATE_FAILURE]);
    expect(flakeFlipIdentities([incomplete])).toEqual([]);

    const complete = completeCheck("tests", "error: complete failure");
    expect(gateFlakeTests(complete)).not.toEqual([UNIDENTIFIED_GATE_FAILURE]);
    expect(flakeFlipIdentities([complete]).length).toBeGreaterThan(0);
  });

  it("does not reuse a checked tree carrying an incomplete red tail", () => {
    const incomplete = legacyCheck("unit", "error: shared failure");
    const record = script(1, {
      slug: "alpha",
      step: "checks",
      tree: "tree-1",
      ok: false,
      checks: [incomplete],
    });
    expect(
      judgedChecks([record], "alpha", "tree-1", tailIdentitySet(incomplete)),
    ).toBeUndefined();
  });

  it("merge gate comparisons charge an incomplete red despite a matching preexisting tail", () => {
    const incomplete = legacyCheck("tests", "error: partial failure");
    expect(
      mergeGateFailures([incomplete], tailIdentitySet(incomplete)).map(
        (check) => check.name,
      ),
    ).toEqual(["tests"]);

    const complete = completeCheck("tests", "error: shared failure");
    expect(mergeGateFailures([complete], tailIdentitySet(complete))).toEqual(
      [],
    );
  });

  it("goal-head does not inherit incomplete base evidence into a judged red", async () => {
    const repo = createTmpRepo();
    try {
      const root = path.join(repo.dir, ".gate-replay-test");
      const runtime = makeStoreRuntime(
        root,
        path.join(root, "goal"),
        path.join(root, "records"),
      );
      await runtime.store.ensureLayout();
      runtime.paths = {
        ...runtime.paths,
        repoRoot: repo.dir,
        goalCheckout: repo.dir,
        integrationBranch: "HEAD",
      };
      const tree = repo.git(["rev-parse", "HEAD^{tree}"]).stdout.trim();
      const base = repo.git(["rev-parse", "HEAD"]).stdout.trim();
      await runtime.store.appendRecord(
        {
          iteration: 0,
          step: "baseline",
          round: 1,
          actor: "script",
          base,
          startedAt: new Date(0).toISOString(),
        },
        {
          ok: false,
          checks: [legacyCheck("tests", "error: shared failure")],
          wallMs: 1,
        },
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
        {
          ok: false,
          checks: [completeCheck("tests", "error: shared failure")],
          tree,
        },
      );
      const judgement = await judgeGoalHead(
        runtime,
        1,
        await runtime.store.listRecords(),
      );
      expect(judgement?.red.map((check) => check.name)).toEqual(["tests"]);
    } finally {
      repo.cleanup();
    }
  }, 60_000);

  it("rechecks the recorded cut tree when the task branch moved past it", async () => {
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
        {
          ok: false,
          checks: [legacyCheck("unit", "error: partial cut red")],
          tree: cutTree,
        },
      );
      const anchor = await runtime.store.appendRecord(
        {
          iteration: 0,
          step: "checks",
          slug: "anchor",
          round: 1,
          actor: "script",
          startedAt: new Date(0).toISOString(),
        },
        {
          ok: false,
          checks: [completeCheck("unit", "error: partial cut red")],
          tree: cutTree,
        },
      );

      const checkout = goalCheckout(repo, goal);
      fs.writeFileSync(path.join(checkout, "goal-moved.txt"), "goal\n");
      repo.git(["add", "goal-moved.txt"], { cwd: checkout });
      repo.git(["commit", "-m", "move goal head"], { cwd: checkout });
      fs.writeFileSync(path.join(ensured.path, "task-moved.txt"), "task\n");
      repo.git(["add", "task-moved.txt"], { cwd: ensured.path });
      repo.git(["commit", "-m", "move task branch"], { cwd: ensured.path });

      const ensuredAgain = await ensureTaskWorktree(runtime, file);
      await ensureCutBaseline(runtime, file, ensuredAgain, {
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
      expect(cuts[0]?.reusedFrom).toBe(anchor.seq);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);

  it("records fresh complete cut evidence for the recorded tree without an anchor", async () => {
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
        {
          ok: false,
          checks: [legacyCheck("unit", "error: partial cut red")],
          tree: cutTree,
        },
      );

      const checkout = goalCheckout(repo, goal);
      fs.writeFileSync(path.join(checkout, "goal-moved.txt"), "goal\n");
      repo.git(["add", "goal-moved.txt"], { cwd: checkout });
      repo.git(["commit", "-m", "move goal head"], { cwd: checkout });
      fs.writeFileSync(path.join(ensured.path, "task-moved.txt"), "task\n");
      repo.git(["add", "task-moved.txt"], { cwd: ensured.path });
      repo.git(["commit", "-m", "move task branch"], { cwd: ensured.path });

      const ensuredAgain = await ensureTaskWorktree(runtime, file);
      await ensureCutBaseline(runtime, file, ensuredAgain, {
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
      expect((cuts[0]?.checks ?? []).some(isIncompleteGateEvidence)).toBe(
        false,
      );
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 120_000);

  it("runs a fast gate against the recorded cut tree in a scratch worktree", async () => {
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
      await runtime.store.appendRecord(
        {
          iteration: 0,
          step: "cut-gates",
          slug: "alpha",
          round: 1,
          actor: "script",
          startedAt: new Date(0).toISOString(),
        },
        {
          ok: false,
          checks: [legacyCheck("cut-tree", "error: partial cut red")],
          tree: cutTree,
        },
      );

      fs.writeFileSync(path.join(ensured.path, "cut-marker.txt"), "moved\n");
      repo.git(["add", "cut-marker.txt"], { cwd: ensured.path });
      repo.git(["commit", "-m", "move task branch"], { cwd: ensured.path });

      const ensuredAgain = await ensureTaskWorktree(runtime, file);
      await ensureCutBaseline(runtime, file, ensuredAgain, {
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
      const checks = cuts[0]?.checks ?? [];
      expect(checks.some(isIncompleteGateEvidence)).toBe(false);
      const check = checks.find((candidate) => candidate.name === "cut-tree");
      expect(check).toBeDefined();
      expect(
        (check?.details as { findingSource?: unknown } | undefined)
          ?.findingSource,
      ).toBe("log");
      // Host shells without usable /tmp stop gates as infra before running;
      // on a healthy host the gate must pass against the recorded cut tree.
      if (!isInfraCheck(check!)) expect(check?.ok).toBe(true);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 120_000);
});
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

  it("sends a tree-less cut record to infra instead of reusing the current judged head", async () => {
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
      await expect(
        ensureCutBaseline(runtime, file, ensuredAgain, {
          iteration: 1,
          round: 1,
        }),
      ).rejects.toThrow(/no recorded tree/);
      const cuts = cutsFor(await runtime.store.listRecords());
      expect(cuts).toHaveLength(2);
      expect(cuts[0]?.tree).toBeUndefined();
      expect(cuts[0]?.reusedFrom).toBeUndefined();
      expect(cuts.some((cut) => cut.reusedFrom === anchor.seq)).toBe(false);
      expect(cuts[0]?.ok).toBe(false);
      expect(cuts[0]?.stop?.kind).toBe("infra");
      expect(
        (cuts[0]?.checks ?? []).some((check) =>
          (check.output ?? "").includes("current-tree failure"),
        ),
      ).toBe(false);

      const inherited = cutPreexisting(
        await runtime.store.listRecords(),
        "alpha",
      );
      expect(
        newGateFailures([anchorCheck], inherited).map((check) => check.name),
      ).toEqual(["unit"]);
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
      const check = (cuts[0]?.checks ?? []).find(
        (candidate) => candidate.name === "cut-tree",
      );
      expect(check).toBeDefined();
      if (!isInfraCheck(check!)) expect(check?.ok).toBe(true);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 240_000);
});
