import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import type { CheckResult } from "../../src/core/checks/types.js";
import { gateConcernIdentity } from "../../src/kernel/concern-dispositions.js";
import { ensureCutBaseline } from "../../src/kernel/cut-gates.js";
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
});
