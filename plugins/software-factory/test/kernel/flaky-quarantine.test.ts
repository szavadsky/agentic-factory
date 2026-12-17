import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { recordedConcernId } from "../../src/core/concerns.js";
import { runDevPipeline } from "../../src/kernel/dev-cicd.js";
import {
  commitGateLedgerRoutes,
  devCicdFileFingerprint,
  evaluateTesterChecks,
  FLIP_QUARANTINE_THRESHOLD,
  ledgerCheckIdentities,
  preexistingWithLedger,
  readGateLedger,
  recordGateFlips,
  recordGoalGateRun,
} from "../../src/kernel/gate-identity-ledger.js";
import {
  gateSignatures,
  newGateFailures,
  runGates,
} from "../../src/kernel/gates.js";
import { rerunGateSubset } from "../../src/kernel/infra-verdict.js";
import { scriptMeta } from "../../src/kernel/record.js";
import type { OpenDevCicdConcern } from "../../src/kernel/types.js";
import { taskWorktreePath } from "../../src/kernel/worktree/names.js";
import { makeTmp } from "../helpers/tmp.js";
import { junitCheck, makeRuntime } from "./flaky-quarantine-setup.js";
import { task } from "./helpers.js";
import { outcome } from "./test-env.js";

describe("flaky-quarantine: repeated flips route once as flaky debt", () => {
  it("quarantines one identity on its second flip and shields later verdicts until the debt closes", async () => {
    const root = makeTmp("factory-flaky-quarantine-");
    const goalDir = path.join(root, "goal");
    const recordsDir = path.join(root, "records");
    try {
      const runtime = makeRuntime(root, goalDir, recordsDir);
      await runtime.store.ensureLayout();
      await runtime.store.writeTask(task("task-a"));
      const red = junitCheck("tests", "case-a", "case-a");
      expect(FLIP_QUARANTINE_THRESHOLD).toBe(2);

      const debtRecords = async () =>
        (await runtime.store.listRecords()).filter((r) => r.step === "debt");

      // First flip: recorded against the identity, nothing routed.
      const first = await recordGateFlips(
        runtime.store,
        ledgerCheckIdentities(red),
        { meta: { iteration: 1, slug: "task-a", round: 1 } },
      );
      expect(first.quarantined).toEqual([]);
      let ledger = await readGateLedger(runtime.store);
      expect(ledger.entries).toHaveLength(1);
      expect(ledger.entries[0]).toMatchObject({
        gate: "tests",
        state: "resolved",
        flipCount: 1,
      });
      expect(await debtRecords()).toHaveLength(0);

      // Second flip on the consecutive task: one flaky debt, open owner.
      const second = await recordGateFlips(
        runtime.store,
        ledgerCheckIdentities(red),
        { meta: { iteration: 1, slug: "task-b", round: 1 } },
      );
      expect(second.quarantined).toHaveLength(1);
      const debts = await debtRecords();
      expect(debts).toHaveLength(1);
      const concerns = debts[0]!.outcome?.concerns ?? [];
      expect(concerns).toHaveLength(1);
      expect(concerns[0]).toMatchObject({
        kind: "debt",
        calibration: "architect",
      });
      expect(concerns[0]!.text).toContain("tests");
      expect(concerns[0]!.text).toContain("quarantined until fixed");
      ledger = await readGateLedger(runtime.store);
      expect(ledger.entries[0]).toMatchObject({
        state: "open",
        flipCount: 2,
        owner: { kind: "debt", id: concerns[0]!.id },
      });

      // Third flip: counted, never re-routed.
      const third = await recordGateFlips(
        runtime.store,
        ledgerCheckIdentities(red),
        { meta: { iteration: 1, slug: "task-c", round: 1 } },
      );
      expect(third.quarantined).toEqual([]);
      expect(await debtRecords()).toHaveLength(1);
      ledger = await readGateLedger(runtime.store);
      expect(ledger.entries[0]).toMatchObject({ flipCount: 3 });

      // Later tasks inherit the quarantined red instead of opening fix rounds,
      // while an identity that never flipped still charges.
      const records = await runtime.store.listRecords();
      const preexisting = await preexistingWithLedger(
        runtime.store,
        records,
        new Set(),
        { task: task("task-c") },
      );
      expect(newGateFailures([red], preexisting)).toEqual([]);
      const other = junitCheck("tests", "case-b", "case-b");
      expect(newGateFailures([other], preexisting)).toHaveLength(1);

      // A repair task claiming the debt is still charged with fixing it.
      const repair = task("repair-flaky", { fixes: [concerns[0]!.id!] });
      await runtime.store.writeTask(repair);
      const repairPreexisting = await preexistingWithLedger(
        runtime.store,
        await runtime.store.listRecords(),
        new Set(),
        { task: repair },
      );
      expect(newGateFailures([red], repairPreexisting)).toHaveLength(1);

      // Closing the debt resolves the quarantine; the next failure routes once.
      await runtime.store.appendRecord(
        scriptMeta(1, "implement", { slug: "task-c" }),
        {
          ok: true,
          outcome: outcome({
            summary: "stabilized the test",
            debtClosed: [{ id: concerns[0]!.id!, reason: "fixed" }],
          }),
        },
      );
      const routed = await evaluateTesterChecks(runtime.store, [red], {
        iteration: 2,
        seq: 99,
      });
      expect(routed.get("tests")).toHaveLength(1);
      ledger = await readGateLedger(runtime.store);
      expect(ledger.entries[0]).toMatchObject({
        state: "resolved",
        flipCount: 3,
      });
      const regression = {
        kind: "risk" as const,
        calibration: "architect" as const,
        text: "slow gate tests is red",
        evidence: "tests",
      };
      await runtime.store.appendRecord(scriptMeta(2, "tester"), {
        ok: false,
        checks: [red],
        outcome: outcome({ summary: "red", concerns: [regression] }),
      });
      await commitGateLedgerRoutes(
        runtime.store,
        [
          {
            identities: routed.get("tests") ?? [],
            owner: { kind: "concern", id: recordedConcernId(regression) },
          },
        ],
        { seq: 101, iteration: 2 },
      );
      const rerouted = await evaluateTesterChecks(runtime.store, [red], {
        iteration: 2,
        seq: 100,
      });
      expect(rerouted.size).toBe(0);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("flaky-quarantine: live debt across producers and gate runs", () => {
  it("dev-cicd identities flipping green on consecutive tasks route one flaky debt and stop re-running", async () => {
    const root = makeTmp("factory-flaky-devcicd-");
    const goalDir = path.join(root, "goal");
    const recordsDir = path.join(root, "records");
    try {
      const log = path.join(root, "runs.log");
      const runtime = makeRuntime(root, goalDir, recordsDir, [
        { id: "tests", command: "bun scripts/run-tests.ts" },
      ]);
      await runtime.store.ensureLayout();
      const runnerScript = [
        'import fs from "node:fs";',
        `const log = ${JSON.stringify(log)};`,
        'fs.appendFileSync(log, process.argv.slice(2).join(",") + "\\n");',
      ].join("\n");
      for (const slug of ["dev-1", "dev-2", "dev-3"]) {
        const wt = taskWorktreePath(runtime, slug);
        fs.mkdirSync(path.join(wt, "scripts"), { recursive: true });
        fs.mkdirSync(path.join(wt, "test"), { recursive: true });
        fs.writeFileSync(path.join(wt, "test/a.test.ts"), "// a\n");
        fs.writeFileSync(path.join(wt, "test/b.test.ts"), "// b\n");
        fs.writeFileSync(path.join(wt, "scripts/run-tests.ts"), runnerScript);
        await runtime.store.writeTask(task(slug));
      }
      const runs = () =>
        fs.existsSync(log)
          ? fs.readFileSync(log, "utf8").trim().split("\n").length
          : 0;
      const debtRecords = async () =>
        (await runtime.store.listRecords()).filter((r) => r.step === "debt");
      const concern = (
        seq: number,
        slug: string,
        summary: string,
      ): OpenDevCicdConcern => ({
        concernSeq: seq,
        slug,
        step: "implement",
        kind: "failing",
        summary,
      });

      // dev-1: reported red, green on re-run — flip 1, no routing.
      const first = await runDevPipeline(
        runtime,
        1,
        concern(1, "dev-1", "test/a.test.ts is red"),
        await runtime.store.listTasks(),
      );
      expect(first.ok).toBe(true);
      expect(first.outcome).toBe("ok");
      expect(first.record.cicdPipeline?.summary).not.toContain("quarantined");
      expect(runs()).toBe(1);
      expect(await debtRecords()).toHaveLength(0);

      // dev-2: same identity flips again — one flaky debt.
      const second = await runDevPipeline(
        runtime,
        1,
        concern(2, "dev-2", "test/a.test.ts is red again"),
        await runtime.store.listTasks(),
      );
      expect(second.ok).toBe(true);
      expect(second.outcome).toBe("ok");
      expect(second.record.cicdPipeline?.summary).toContain(
        "quarantined 1 flaky identity as debt",
      );
      expect(runs()).toBe(2);
      expect(await debtRecords()).toHaveLength(1);
      const ledger = await readGateLedger(runtime.store);
      const entry = ledger.entries.find(
        (e) =>
          e.fingerprint ===
          devCicdFileFingerprint("tests", "failing", "test/a.test.ts"),
      );
      expect(entry).toMatchObject({
        gate: "tests",
        state: "open",
        flipCount: 2,
        owner: { kind: "debt" },
      });

      // dev-3: same report is already owned — no re-run, no second debt.
      const third = await runDevPipeline(
        runtime,
        1,
        concern(3, "dev-3", "test/a.test.ts is red on my tree too"),
        await runtime.store.listTasks(),
      );
      expect(third.ok).toBe(true);
      expect(third.outcome).toBe("ok");
      expect(third.record.cicdPipeline?.summary).toContain("already owned");
      expect(runs()).toBe(2);
      expect(await debtRecords()).toHaveLength(1);

      // Quarantine is per identity: a new file still runs and records its flip.
      const fourth = await runDevPipeline(
        runtime,
        1,
        concern(4, "dev-3", "test/b.test.ts is red"),
        await runtime.store.listTasks(),
      );
      expect(fourth.ok).toBe(true);
      expect(fourth.outcome).toBe("ok");
      expect(runs()).toBe(3);
      expect(await debtRecords()).toHaveLength(1);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("kernel gate re-runs flipping on consecutive runs quarantine once and shield the next red", async () => {
    const root = makeTmp("factory-flaky-rerun-");
    const goalDir = path.join(root, "goal");
    const recordsDir = path.join(root, "records");
    try {
      const runtime = makeRuntime(root, goalDir, recordsDir, [
        { id: "tests", command: "bash gate.sh" },
      ]);
      await runtime.store.ensureLayout();
      const gateDir = path.join(root, "gate");
      fs.mkdirSync(gateDir, { recursive: true });
      fs.writeFileSync(
        path.join(gateDir, "gate.sh"),
        [
          "c=$(cat .count 2>/dev/null || echo 0)",
          "c=$((c + 1))",
          'echo "$c" > .count',
          "if [ $((c % 2)) -eq 1 ]; then",
          '  echo "FAIL case-x"',
          "  exit 1",
          "fi",
          "echo ok",
          "",
        ].join("\n"),
      );
      const flakes = async () =>
        (await runtime.store.listRecords()).filter(
          (r) => r.step === "gate-flake",
        );
      const debts = async () =>
        (await runtime.store.listRecords()).filter((r) => r.step === "debt");

      // Run 1 red, re-run green: flip 1, a gate-flake, no debt.
      const red = await runGates(runtime, gateDir);
      expect(red).toHaveLength(1);
      expect(red[0]!.ok).toBe(false);
      const flipped = await rerunGateSubset(
        runtime,
        gateDir,
        "tree-1",
        red,
        new Set(["tests"]),
        { meta: { iteration: 1, slug: "task-a", round: 1 } },
      );
      expect(flipped[0]!.ok).toBe(true);
      expect(await flakes()).toHaveLength(1);
      expect(await debts()).toHaveLength(0);

      // Run 3 red, re-run green: flip 2, one flaky debt.
      const redAgain = await runGates(runtime, gateDir);
      expect(redAgain[0]!.ok).toBe(false);
      const flippedAgain = await rerunGateSubset(
        runtime,
        gateDir,
        "tree-2",
        redAgain,
        new Set(["tests"]),
        { meta: { iteration: 1, slug: "task-b", round: 1 } },
      );
      expect(flippedAgain[0]!.ok).toBe(true);
      expect(await flakes()).toHaveLength(2);
      expect(await debts()).toHaveLength(1);

      // Run 5 red: quarantined, so the verdict inherits it without a re-run.
      const stillRed = await runGates(runtime, gateDir);
      expect(stillRed[0]!.ok).toBe(false);
      const preexisting = await preexistingWithLedger(
        runtime.store,
        await runtime.store.listRecords(),
        new Set(),
        { task: task("task-c") },
      );
      expect(newGateFailures(stillRed, preexisting)).toEqual([]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps open debt through ordinary greens and charges different reds", async () => {
    const root = makeTmp("factory-flaky-quarantine-open-");
    const goalDir = path.join(root, "goal");
    const recordsDir = path.join(root, "records");
    try {
      const runtime = makeRuntime(root, goalDir, recordsDir);
      await runtime.store.ensureLayout();
      const red = junitCheck("tests", "case-a", "case-a");
      const identities = ledgerCheckIdentities(red);
      const meta = { meta: { iteration: 1, slug: "task-a", round: 1 } };
      await recordGateFlips(runtime.store, identities, meta);
      const second = await recordGateFlips(runtime.store, identities, meta);
      expect(second.quarantined).toHaveLength(1);
      const debts = (await runtime.store.listRecords()).filter(
        (r) => r.step === "debt",
      );
      expect(debts).toHaveLength(1);
      const debtId = debts[0]!.outcome!.concerns![0]!.id!;
      const entry = async () =>
        (await readGateLedger(runtime.store)).entries.find(
          (e) => e.fingerprint === identities[0]!.fingerprint,
        );
      const debt = { state: "open", owner: { kind: "debt", id: debtId } };
      await evaluateTesterChecks(runtime.store, [{ ...red, ok: true }], {
        iteration: 2,
        seq: 50,
      });
      await recordGoalGateRun(runtime.store, [{ ...red, ok: true }], {
        source: "goal-head",
        seq: 60,
      });
      expect(await entry()).toMatchObject(debt);
      const rerouted = await evaluateTesterChecks(runtime.store, [red], {
        iteration: 2,
        seq: 51,
      });
      expect(rerouted.size).toBe(0);
      const preexisting = await preexistingWithLedger(
        runtime.store,
        await runtime.store.listRecords(),
        new Set(),
      );
      expect(newGateFailures([red], preexisting)).toEqual([]);
      const other = junitCheck("tests", "case-b", "case-b");
      const otherRoute = await evaluateTesterChecks(runtime.store, [other], {
        iteration: 2,
        seq: 52,
      });
      expect(otherRoute.get("tests")).toHaveLength(1);
      expect(newGateFailures([other], preexisting)).toHaveLength(1);
      expect(await entry()).toMatchObject(debt);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("flaky-quarantine: silent reds never quarantine", () => {
  it("two flips open no debt and a later silent red still charges the task", async () => {
    const root = makeTmp("factory-flaky-silent-");
    const goalDir = path.join(root, "goal");
    const recordsDir = path.join(root, "records");
    try {
      const runtime = makeRuntime(root, goalDir, recordsDir, [
        { id: "tests", command: "bash gate.sh" },
      ]);
      await runtime.store.ensureLayout();
      const gateDir = path.join(root, "gate");
      fs.mkdirSync(gateDir, { recursive: true });
      // Odd runs exit red without a line of output, so the run names no test.
      fs.writeFileSync(
        path.join(gateDir, "gate.sh"),
        [
          "c=$(cat .count 2>/dev/null || echo 0)",
          "c=$((c + 1))",
          'echo "$c" > .count',
          "if [ $((c % 2)) -eq 1 ]; then",
          "  exit 1",
          "fi",
          "",
        ].join("\n"),
      );
      const flakes = async () =>
        (await runtime.store.listRecords()).filter(
          (r) => r.step === "gate-flake",
        );
      const debts = async () =>
        (await runtime.store.listRecords()).filter((r) => r.step === "debt");

      for (const [slug, flakeCount] of [
        ["task-a", 1],
        ["task-b", 2],
      ] as const) {
        const red = await runGates(runtime, gateDir);
        expect(red).toHaveLength(1);
        expect(red[0]!.ok).toBe(false);
        expect(gateSignatures(red[0]!)).toEqual(new Set());
        const flipped = await rerunGateSubset(
          runtime,
          gateDir,
          `tree-${slug}`,
          red,
          new Set(["tests"]),
          { meta: { iteration: 1, slug, round: 1 } },
        );
        expect(flipped[0]!.ok).toBe(true);
        expect(await flakes()).toHaveLength(flakeCount);
      }

      // No quarantine entry exists, so a later silent red charges the task.
      const later = await runGates(runtime, gateDir);
      expect(later).toHaveLength(1);
      expect(later[0]!.ok).toBe(false);
      const preexisting = await preexistingWithLedger(
        runtime.store,
        await runtime.store.listRecords(),
        new Set(),
        { task: task("task-c") },
      );
      expect(newGateFailures(later, preexisting)).toHaveLength(1);
      expect(await debts()).toHaveLength(0);
      expect(
        (await readGateLedger(runtime.store)).entries.filter(
          (entry) => entry.state === "open",
        ),
      ).toEqual([]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
