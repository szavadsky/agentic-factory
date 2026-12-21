import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { CICD_REPAIR_TYPE } from "../../src/kernel/cicd-repair-types.js";
import { runDevPipeline } from "../../src/kernel/dev-cicd.js";
import {
  concernFallbackIdentity,
  customPipelineBody,
  settleDevPipelineLedger,
  targetFileIdentity,
} from "../../src/kernel/dev-cicd-ledger.js";
import { partitionDebts } from "../../src/kernel/derive/debt.js";
import { newGateFailures } from "../../src/kernel/gates.js";
import { scriptMeta } from "../../src/kernel/record.js";
import {
  devCicdFileFingerprint,
  evaluateTesterChecks,
  filterNewOrRegressedIdentities,
  preexistingWithLedger,
  readGateLedger,
  recordGateFlips,
  recordGoalGateRun,
} from "../../src/kernel/gate-identity-ledger.js";
import type { OpenDevCicdConcern } from "../../src/kernel/types.js";
import { taskWorktreePath } from "../../src/kernel/worktree/names.js";
import { makeTmp } from "../helpers/tmp.js";
import { junitCheck, makeRuntime } from "./flaky-quarantine-setup.js";
import { task } from "./helpers.js";
import { outcome } from "./test-env.js";

describe("flaky-quarantine: only kernel-observed flips count", () => {
  it("custom pipeline fixed and ok closures resolve without recording flips or debt", async () => {
    const root = makeTmp("factory-flaky-fixed-");
    const goalDir = path.join(root, "goal");
    const recordsDir = path.join(root, "records");
    try {
      const runtime = makeRuntime(root, goalDir, recordsDir);
      await runtime.store.ensureLayout();
      await runtime.store.writeTask(task("task-a"));
      const identity = targetFileIdentity("tests", "failing", "test/a.test.ts");
      // One genuine flip first: a later fix must not become the second flip.
      await recordGateFlips(runtime.store, [identity], {});
      const concern: OpenDevCicdConcern = {
        concernSeq: 1,
        slug: "task-a",
        step: "implement",
        kind: "failing",
        summary: "test/a.test.ts is red",
      };
      for (const closure of ["fixed", "ok"] as const) {
        const body = customPipelineBody(
          { outcome: closure, summary: `${closure} test/a.test.ts` },
          concern,
          "tests",
          root,
          [identity],
          [],
        );
        expect(body.resolvedIdentities).toHaveLength(1);
        expect(body.flippedIdentities).toHaveLength(0);
        const summary = await settleDevPipelineLedger(
          runtime,
          1,
          5,
          concern,
          body,
        );
        expect(summary).not.toContain("quarantined");
      }
      const ledger = await readGateLedger(runtime.store);
      expect(ledger.entries).toHaveLength(1);
      expect(ledger.entries[0]).toMatchObject({
        gate: "tests",
        state: "resolved",
        flipCount: 1,
      });
      expect(ledger.entries[0]!.owner).toBeUndefined();
      const debts = (await runtime.store.listRecords()).filter(
        (r) => r.step === "debt",
      );
      expect(debts).toHaveLength(0);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("too-slow greens within bound resolve without recording flips", async () => {
    const root = makeTmp("factory-flaky-tooslow-");
    const goalDir = path.join(root, "goal");
    const recordsDir = path.join(root, "records");
    try {
      const runtime = makeRuntime(root, goalDir, recordsDir, [
        { id: "tests", command: "bun scripts/run-tests.ts" },
      ]);
      await runtime.store.ensureLayout();
      const wt = taskWorktreePath(runtime, "slow-1");
      fs.mkdirSync(path.join(wt, "scripts"), { recursive: true });
      fs.mkdirSync(path.join(wt, "test"), { recursive: true });
      fs.writeFileSync(path.join(wt, "test/a.test.ts"), "// a\n");
      fs.writeFileSync(
        path.join(wt, "scripts/run-tests.ts"),
        "process.exit(0);\n",
      );
      await runtime.store.writeTask(task("slow-1"));
      const result = await runDevPipeline(
        runtime,
        1,
        {
          concernSeq: 1,
          slug: "slow-1",
          step: "implement",
          kind: "too-slow",
          summary: "test/a.test.ts is slow",
        },
        await runtime.store.listTasks(),
      );
      expect(result.ok).toBe(true);
      expect(result.outcome).toBe("ok");
      expect(result.record.cicdPipeline?.summary).toContain(
        "green within suite bound",
      );
      expect(result.record.cicdPipeline?.summary).not.toContain("quarantined");
      const ledger = await readGateLedger(runtime.store);
      expect(
        ledger.entries.filter(
          (e) =>
            e.fingerprint ===
            devCicdFileFingerprint("tests", "too-slow", "test/a.test.ts"),
        ),
      ).toHaveLength(0);
      const debts = (await runtime.store.listRecords()).filter(
        (r) => r.step === "debt",
      );
      expect(debts).toHaveLength(0);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("unnamed kernel greens flip only for red-asserting kinds", async () => {
    const root = makeTmp("factory-flaky-fullsuite-");
    const goalDir = path.join(root, "goal");
    const recordsDir = path.join(root, "records");
    try {
      const runtime = makeRuntime(root, goalDir, recordsDir, [
        { id: "tests", command: "bun scripts/run-tests.ts" },
      ]);
      await runtime.store.ensureLayout();
      const wt = taskWorktreePath(runtime, "full-1");
      fs.mkdirSync(path.join(wt, "scripts"), { recursive: true });
      fs.mkdirSync(path.join(wt, "test"), { recursive: true });
      fs.writeFileSync(path.join(wt, "test/a.test.ts"), "// a\n");
      fs.writeFileSync(
        path.join(wt, "scripts/run-tests.ts"),
        "process.exit(0);\n",
      );
      await runtime.store.writeTask(task("full-1"));
      const tasks = await runtime.store.listTasks();
      const mkConcern = (
        seq: number,
        kind: OpenDevCicdConcern["kind"],
        summary: string,
      ): OpenDevCicdConcern => ({
        concernSeq: seq,
        slug: "full-1",
        step: "implement",
        kind,
        summary,
      });
      const failingConcern = mkConcern(1, "failing", "suite is red on CI");
      const flakyConcern = mkConcern(2, "flaky", "suite is flaky on CI");
      const slowConcern = mkConcern(3, "too-slow", "suite is slow on CI");
      for (const c of [failingConcern, flakyConcern, slowConcern]) {
        const result = await runDevPipeline(runtime, 1, c, tasks);
        expect(result.ok).toBe(true);
        expect(result.outcome).toBe("ok");
        expect(result.record.cicdPipeline?.summary).not.toContain(
          "quarantined",
        );
      }
      const ledger = await readGateLedger(runtime.store);
      const byFp = (fp: string) =>
        ledger.entries.find((e) => e.fingerprint === fp);
      expect(
        byFp(concernFallbackIdentity("tests", failingConcern).fingerprint),
      ).toMatchObject({ state: "resolved", flipCount: 1 });
      expect(
        byFp(concernFallbackIdentity("tests", flakyConcern).fingerprint),
      ).toMatchObject({ state: "resolved", flipCount: 1 });
      expect(
        byFp(concernFallbackIdentity("tests", slowConcern).fingerprint),
      ).toBeUndefined();
      const debts = (await runtime.store.listRecords()).filter(
        (r) => r.step === "debt",
      );
      expect(debts).toHaveLength(0);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("runnerless kernel greens flip only for red-asserting kinds", async () => {
    const root = makeTmp("factory-flaky-declared-");
    const goalDir = path.join(root, "goal");
    const recordsDir = path.join(root, "records");
    try {
      const runtime = makeRuntime(root, goalDir, recordsDir, [
        { id: "tests", command: "true" },
      ]);
      await runtime.store.ensureLayout();
      fs.mkdirSync(taskWorktreePath(runtime, "decl-1"), { recursive: true });
      await runtime.store.writeTask(task("decl-1"));
      const tasks = await runtime.store.listTasks();
      const failingConcern: OpenDevCicdConcern = {
        concernSeq: 1,
        slug: "decl-1",
        step: "implement",
        kind: "failing",
        summary: "suite is red on CI",
      };
      const slowConcern: OpenDevCicdConcern = {
        concernSeq: 2,
        slug: "decl-1",
        step: "implement",
        kind: "too-slow",
        summary: "suite is slow on CI",
      };
      const failing = await runDevPipeline(runtime, 1, failingConcern, tasks);
      expect(failing.ok).toBe(true);
      expect(failing.outcome).toBe("ok");
      expect(failing.record.cicdPipeline?.summary).toContain("green");
      const slow = await runDevPipeline(runtime, 1, slowConcern, tasks);
      expect(slow.ok).toBe(true);
      expect(slow.outcome).toBe("ok");
      const ledger = await readGateLedger(runtime.store);
      const byFp = (fp: string) =>
        ledger.entries.find((e) => e.fingerprint === fp);
      expect(
        byFp(concernFallbackIdentity("tests", failingConcern).fingerprint),
      ).toMatchObject({ state: "resolved", flipCount: 1 });
      expect(
        byFp(concernFallbackIdentity("tests", slowConcern).fingerprint),
      ).toBeUndefined();
      const debts = (await runtime.store.listRecords()).filter(
        (r) => r.step === "debt",
      );
      expect(debts).toHaveLength(0);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
describe("flaky-quarantine: dev-cicd debt ownership", () => {
  it("keeps dev file and fallback owners independent and open through ordinary greens", async () => {
    const root = makeTmp("factory-flaky-devcicd-owners-");
    const goalDir = path.join(root, "goal");
    const recordsDir = path.join(root, "records");
    try {
      const runtime = makeRuntime(root, goalDir, recordsDir, [
        { id: "tests", command: "true" },
      ]);
      await runtime.store.ensureLayout();
      await runtime.store.writeTask(task("task-a"));
      const fileIdentity = targetFileIdentity(
        "tests",
        "failing",
        "test/a.test.ts",
      );
      const fallbackIdentity = concernFallbackIdentity("tests", {
        kind: "failing",
        summary: "test/a.test.ts",
      });
      expect(fileIdentity.label).toBe(fallbackIdentity.label);
      expect(fileIdentity.fingerprint).not.toBe(fallbackIdentity.fingerprint);
      const meta = (slug: string) => ({
        meta: { iteration: 1, slug, round: 1 },
      });
      for (const [identity, slug] of [
        [fileIdentity, "task-a"],
        [fallbackIdentity, "task-b"],
      ] as const) {
        expect(
          (await recordGateFlips(runtime.store, [identity], meta(slug)))
            .quarantined,
        ).toEqual([]);
        expect(
          (await recordGateFlips(runtime.store, [identity], meta(slug)))
            .quarantined,
        ).toHaveLength(1);
      }
      const entryFor = async (identity: typeof fileIdentity) =>
        (await readGateLedger(runtime.store)).entries.find(
          (e) =>
            e.gate === identity.gate && e.fingerprint === identity.fingerprint,
        );
      const fileEntry = await entryFor(fileIdentity);
      const fallbackEntry = await entryFor(fallbackIdentity);
      expect(fileEntry).toMatchObject({
        state: "open",
        owner: { kind: "debt" },
      });
      expect(fallbackEntry).toMatchObject({
        state: "open",
        owner: { kind: "debt" },
      });
      expect(fileEntry!.owner!.id).not.toBe(fallbackEntry!.owner!.id);
      const openDebts = partitionDebts(
        await runtime.store.listRecords(),
      ).open.map((d) => d.id);
      expect(openDebts).toEqual(
        expect.arrayContaining([
          fileEntry!.owner!.id,
          fallbackEntry!.owner!.id,
        ]),
      );
      // A reconciliation lookup keeps both exact keys live.
      const known = await filterNewOrRegressedIdentities(
        runtime.store,
        [fileIdentity],
        { iteration: 2 },
      );
      expect(known.newOrRegressed).toEqual([]);
      expect(known.known).toHaveLength(1);
      expect(await entryFor(fallbackIdentity)).toMatchObject({
        state: "open",
        owner: { kind: "debt", id: fallbackEntry!.owner!.id },
      });
      // Ordinary tester and goal-head greens do not close the open debt.
      const green = {
        name: "tests",
        ok: true,
        summary: "pass",
        output: "",
        fingerprint: "tests",
      };
      await evaluateTesterChecks(runtime.store, [green], {
        iteration: 2,
        seq: 10,
      });
      await recordGoalGateRun(runtime.store, [green], {
        source: "goal-head",
        seq: 11,
      });
      expect(await entryFor(fileIdentity)).toMatchObject({
        state: "open",
        owner: { kind: "debt", id: fileEntry!.owner!.id },
      });
      expect(await entryFor(fallbackIdentity)).toMatchObject({
        state: "open",
        owner: { kind: "debt", id: fallbackEntry!.owner!.id },
      });
      // A tester test-case red has a different ledger key and still charges.
      const testerRed = junitCheck("tests", "case-a", "works");
      const routed = await evaluateTesterChecks(runtime.store, [testerRed], {
        iteration: 2,
        seq: 12,
      });
      expect(routed.get("tests")).toHaveLength(1);
      const preexisting = await preexistingWithLedger(
        runtime.store,
        await runtime.store.listRecords(),
        new Set(),
        { task: task("task-c") },
      );
      expect(newGateFailures([testerRed], preexisting)).toHaveLength(1);
      expect(await entryFor(fileIdentity)).toMatchObject({ state: "open" });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("requires two new flips after debt closure and keeps the old debt record", async () => {
    const root = makeTmp("factory-flaky-devcicd-reclose-");
    const goalDir = path.join(root, "goal");
    const recordsDir = path.join(root, "records");
    try {
      const runtime = makeRuntime(root, goalDir, recordsDir);
      await runtime.store.ensureLayout();
      const identity = targetFileIdentity("tests", "failing", "test/a.test.ts");
      const meta = (slug: string) => ({
        meta: { iteration: 1, slug, round: 1 },
      });
      const debts = async () =>
        (await runtime.store.listRecords()).filter((r) => r.step === "debt");
      await recordGateFlips(runtime.store, [identity], meta("task-a"));
      expect(
        (await recordGateFlips(runtime.store, [identity], meta("task-b")))
          .quarantined,
      ).toHaveLength(1);
      const oldDebt = (await debts())[0]!;
      const oldId = oldDebt.outcome!.concerns![0]!.id!;
      await runtime.store.appendRecord(
        scriptMeta(2, "implement", { slug: "task-b" }),
        {
          ok: true,
          outcome: outcome({
            summary: "fixed",
            debtClosed: [{ id: oldId, reason: "fixed" }],
          }),
        },
      );
      const first = await recordGateFlips(
        runtime.store,
        [identity],
        meta("task-c"),
      );
      expect(first.quarantined).toEqual([]);
      expect(await debts()).toHaveLength(1);
      let ledger = await readGateLedger(runtime.store);
      expect(
        ledger.entries.find((e) => e.fingerprint === identity.fingerprint)
          ?.state,
      ).toBe("resolved");
      const second = await recordGateFlips(
        runtime.store,
        [identity],
        meta("task-d"),
      );
      expect(second.quarantined).toHaveLength(1);
      const after = await debts();
      expect(after).toHaveLength(2);
      expect(
        after.some((r) => r.outcome?.concerns?.some((c) => c.id === oldId)),
      ).toBe(true);
      const newId = after.find((r) =>
        r.outcome?.concerns?.some((c) => c.id !== oldId),
      )!.outcome!.concerns![0]!.id!;
      expect(newId).not.toBe(oldId);
      ledger = await readGateLedger(runtime.store);
      expect(
        ledger.entries.find((e) => e.fingerprint === identity.fingerprint),
      ).toMatchObject({
        state: "open",
        owner: { kind: "debt", id: newId },
      });
      const open = partitionDebts(await runtime.store.listRecords()).open.map(
        (d) => d.id,
      );
      expect(open).toContain(newId);
      expect(open).not.toContain(oldId);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
describe("settleDevPipelineLedger repair evidence", () => {
  const repairTaskBody = async (runtime: ReturnType<typeof makeRuntime>) => {
    const repairTask = (await runtime.store.listTasks()).find(
      (t) => t.type === CICD_REPAIR_TYPE,
    );
    expect(repairTask).toBeDefined();
    return repairTask!.body;
  };

  it("temporary workaround repair task carries concern evidence, summary, log, and record paths", async () => {
    const root = makeTmp("factory-flaky-repair-skip-");
    const goalDir = path.join(root, "goal");
    const recordsDir = path.join(root, "records");
    try {
      const runtime = makeRuntime(root, goalDir, recordsDir);
      await runtime.store.ensureLayout();
      await runtime.store.writeTask(task("task-a"));
      const concern: OpenDevCicdConcern = {
        concernSeq: 1,
        slug: "task-a",
        step: "implement",
        kind: "failing",
        summary: "tests gate red: test/a.test.ts",
        evidence: "record 00046 shows the red under load",
      };
      const recordDir = path.join(
        recordsDir,
        "00005-i1-task-a-dev-pipeline-r1",
      );
      const outcomePath = path.join(recordDir, "outcome", "dev-pipeline.yaml");
      fs.mkdirSync(path.dirname(outcomePath), { recursive: true });
      fs.writeFileSync(`${outcomePath}.log`, "skipped test/a.test.ts\n");
      await settleDevPipelineLedger(
        runtime,
        1,
        5,
        concern,
        {
          outcome: "temporary workaround",
          summary: "skipping test/a.test.ts until fixed",
          skipTests: ["test/a.test.ts"],
          routedIdentities: [],
          resolvedIdentities: [],
          flippedIdentities: [],
        },
        { recordDir, outcomePath },
      );
      const body = await repairTaskBody(runtime);
      expect(body).toContain("record 00046 shows the red under load");
      expect(body).toContain("skipping test/a.test.ts until fixed");
      expect(body).toContain(`${outcomePath}.log`);
      expect(body).toContain(recordDir);
      expect(body).toContain(recordsDir);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("cannot-close repair task carries concern evidence, summary, and record paths", async () => {
    const root = makeTmp("factory-flaky-repair-cannot-close-");
    const goalDir = path.join(root, "goal");
    const recordsDir = path.join(root, "records");
    try {
      const runtime = makeRuntime(root, goalDir, recordsDir);
      await runtime.store.ensureLayout();
      await runtime.store.writeTask(task("task-a"));
      const concern: OpenDevCicdConcern = {
        concernSeq: 1,
        slug: "task-a",
        step: "implement",
        kind: "failing",
        summary: "fast gates red; log /tmp/gates.log",
        evidence: "raising evidence",
      };
      const recordDir = path.join(
        recordsDir,
        "00006-i1-task-a-dev-pipeline-r1",
      );
      const outcomePath = path.join(recordDir, "outcome", "dev-pipeline.yaml");
      fs.mkdirSync(path.dirname(outcomePath), { recursive: true });
      fs.writeFileSync(`${outcomePath}.log`, "fast gates red\n");
      await settleDevPipelineLedger(
        runtime,
        1,
        6,
        concern,
        {
          outcome: "cannot close",
          summary: "fast gates red; log /tmp/gates.log",
          routedIdentities: [],
          resolvedIdentities: [],
          flippedIdentities: [],
        },
        { recordDir, outcomePath },
      );
      const body = await repairTaskBody(runtime);
      expect(body).toContain("raising evidence");
      expect(body).toContain("fast gates red; log /tmp/gates.log");
      expect(body).toContain(recordDir);
      expect(body).toContain(recordsDir);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
