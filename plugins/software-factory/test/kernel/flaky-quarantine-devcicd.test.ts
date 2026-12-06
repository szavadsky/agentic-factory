import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { runDevPipeline } from "../../src/kernel/dev-cicd.js";
import {
  concernFallbackIdentity,
  customPipelineBody,
  settleDevPipelineLedger,
  targetFileIdentity,
} from "../../src/kernel/dev-cicd-ledger.js";
import {
  devCicdFileFingerprint,
  readGateLedger,
  recordGateFlips,
} from "../../src/kernel/gate-identity-ledger.js";
import type { OpenDevCicdConcern } from "../../src/kernel/types.js";
import { taskWorktreePath } from "../../src/kernel/worktree/names.js";
import { makeTmp } from "../helpers/tmp.js";
import { makeRuntime } from "./flaky-quarantine-setup.js";
import { task } from "./helpers.js";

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
        needsArchitect: false,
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
          needsArchitect: false,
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
        needsArchitect: false,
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
        needsArchitect: false,
      };
      const slowConcern: OpenDevCicdConcern = {
        concernSeq: 2,
        slug: "decl-1",
        step: "implement",
        kind: "too-slow",
        summary: "suite is slow on CI",
        needsArchitect: false,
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
