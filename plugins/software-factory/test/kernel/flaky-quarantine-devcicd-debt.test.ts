import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { CICD_REPAIR_TYPE } from "../../src/kernel/cicd-repair-types.js";
import { partitionDebts } from "../../src/kernel/derive/debt.js";
import {
  concernFallbackIdentity,
  settleDevPipelineLedger,
  targetFileIdentity,
} from "../../src/kernel/dev-cicd-ledger.js";
import {
  evaluateTesterChecks,
  filterNewOrRegressedIdentities,
  preexistingWithLedger,
  readGateLedger,
  recordGateFlips,
  recordGoalGateRun,
} from "../../src/kernel/gate-identity-ledger.js";
import { newGateFailures } from "../../src/kernel/gates.js";
import { scriptMeta } from "../../src/kernel/record.js";
import type { OpenDevCicdConcern } from "../../src/kernel/types.js";
import { makeTmp } from "../helpers/tmp.js";
import { junitCheck, makeRuntime } from "./flaky-quarantine-setup.js";
import { task } from "./helpers.js";
import { outcome } from "./test-env.js";

async function debtRuntime(gates?: Parameters<typeof makeRuntime>[3]) {
  const root = makeTmp("factory-flaky-devcicd-");
  const recordsDir = path.join(root, "records");
  const runtime = makeRuntime(root, path.join(root, "goal"), recordsDir, gates);
  await runtime.store.ensureLayout();
  await runtime.store.writeTask(task("task-a"));
  return { runtime, recordsDir };
}

describe("flaky-quarantine: dev-cicd debt ownership", () => {
  it("keeps dev file and fallback owners independent and open through ordinary greens", async () => {
    const { runtime } = await debtRuntime([{ id: "tests", command: "true" }]);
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
      expect.arrayContaining([fileEntry!.owner!.id, fallbackEntry!.owner!.id]),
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
  });

  it("requires two new flips after debt closure and keeps the old debt record", async () => {
    const { runtime } = await debtRuntime();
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
          ending: { ending: "integrate" },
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
      ledger.entries.find((e) => e.fingerprint === identity.fingerprint)?.state,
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

  for (const row of [
    {
      outcome: "temporary workaround" as const,
      seq: 5,
      summary: "tests gate red: test/a.test.ts",
      evidence: "record 00046 shows the red under load",
      reported: "skipping test/a.test.ts until fixed",
      skipTests: ["test/a.test.ts"],
      logged: true,
    },
    {
      outcome: "cannot close" as const,
      seq: 6,
      summary: "fast gates red; log /tmp/gates.log",
      evidence: "raising evidence",
      reported: "fast gates red; log /tmp/gates.log",
      logged: false,
    },
  ]) {
    it(`${row.outcome} repair task carries concern evidence, summary, and record paths`, async () => {
      const { runtime, recordsDir } = await debtRuntime();
      const concern: OpenDevCicdConcern = {
        concernSeq: 1,
        slug: "task-a",
        step: "implement",
        kind: "failing",
        summary: row.summary,
        evidence: row.evidence,
      };
      const recordDir = path.join(
        recordsDir,
        `0000${row.seq}-i1-task-a-dev-pipeline-r1`,
      );
      const outcomePath = path.join(recordDir, "outcome", "dev-pipeline.yaml");
      fs.mkdirSync(path.dirname(outcomePath), { recursive: true });
      fs.writeFileSync(`${outcomePath}.log`, "log\n");
      await settleDevPipelineLedger(
        runtime,
        1,
        row.seq,
        concern,
        {
          outcome: row.outcome,
          summary: row.reported,
          ...(row.skipTests ? { skipTests: row.skipTests } : {}),
          routedIdentities: [],
          resolvedIdentities: [],
          flippedIdentities: [],
        },
        { recordDir, outcomePath },
      );
      const body = await repairTaskBody(runtime);
      expect(body).toContain(row.evidence);
      expect(body).toContain(row.reported);
      expect(body).toContain(recordDir);
      expect(body).toContain(recordsDir);
      if (row.logged) expect(body).toContain(`${outcomePath}.log`);
    });
  }
});
