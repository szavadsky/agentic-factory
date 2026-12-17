import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { makeFinding } from "../../src/core/checks/findings.js";
import type { CheckResult } from "../../src/core/checks/types.js";
import { recordedConcernId } from "../../src/core/concerns.js";
import { partitionDebts } from "../../src/kernel/derive/debt.js";
import {
  commitGateLedgerRoutes,
  evaluateTesterChecks,
  filterNewOrRegressedIdentities,
  GATE_LEDGER_FILE,
  ledgerCheckIdentities,
  preexistingWithLedger,
  readGateLedger,
  recordGateFlips,
  resolveGateLedgerIdentities,
} from "../../src/kernel/gate-identity-ledger.js";
import {
  newGateFailures,
  UNIDENTIFIED_GATE_FAILURE,
} from "../../src/kernel/gates.js";
import { scriptMeta } from "../../src/kernel/record.js";
import { createFolderStore } from "../../src/kernel/store.js";
import { makeTmp } from "../helpers/tmp.js";
import {
  makeSlowJunitCheck,
  slowGateConcern,
  TEST_TIMEOUT_MS,
} from "./gate-identity-ledger-helpers.js";
import { outcome } from "./test-env.js";

describe("gate-identity-ledger: timestamp normalization and boundary debounce", () => {
  it(
    "normalizes timestamped failures and falls back to UNIDENTIFIED_GATE_FAILURE for volatile/empty outputs",
    async () => {
      const root = makeTmp("factory-gate-ledger-ts-");
      const goalDir = path.join(root, "goal");
      const recordsDir = path.join(root, "records");
      try {
        const store = createFolderStore(
          goalDir,
          undefined,
          {},
          undefined,
          recordsDir,
        );
        await store.ensureLayout();

        // Pure timestamp line collapses to UNIDENTIFIED_GATE_FAILURE.
        const tsOnly: CheckResult = {
          name: "e2e",
          ok: false,
          summary: "exit 1",
          output: "2026-12-06T06:49:07.123Z",
          fingerprint: "fp1",
          details: { findingSource: "log" },
        };
        expect(ledgerCheckIdentities(tsOnly).map((i) => i.fingerprint)).toEqual(
          [UNIDENTIFIED_GATE_FAILURE],
        );

        // Timestamped message finding normalizes across runs so only 1 route occurs.
        const run1: CheckResult = {
          name: "e2e",
          ok: false,
          summary: "1 failing",
          output: "",
          fingerprint: "fp-r1",
          details: {
            findingSource: "report",
            findings: [
              makeFinding({
                check: "e2e",
                tool: "custom",
                severity: "error",
                message: "[2026-12-06T06:00:01Z] connection refused (142ms)",
              }),
            ],
          },
        };
        const run2: CheckResult = {
          name: "e2e",
          ok: false,
          summary: "1 failing",
          output: "",
          fingerprint: "fp-r2",
          details: {
            findingSource: "report",
            findings: [
              makeFinding({
                check: "e2e",
                tool: "custom",
                severity: "error",
                message: "[2026-12-06T06:01:09Z] connection refused (389ms)",
              }),
            ],
          },
        };

        const tsConcern = slowGateConcern("e2e");
        const tsConcernId = recordedConcernId(tsConcern);
        const route1 = await evaluateTesterChecks(store, [run1], {
          iteration: 0,
          seq: 1,
        });
        expect(route1.get("e2e")).toHaveLength(1);
        await commitGateLedgerRoutes(
          store,
          [
            {
              identities: route1.get("e2e") ?? [],
              owner: { kind: "concern", id: tsConcernId },
            },
          ],
          { seq: 1, iteration: 0 },
        );

        // Without explicit concern resolution, a second run with different timestamps is suppressed.
        await store.appendRecord(scriptMeta(0, "tester"), {
          ok: false,
          checks: [run1],
          outcome: outcome({
            summary: "red",
            concerns: [tsConcern],
          }),
        });
        const route2 = await evaluateTesterChecks(store, [run2], {
          iteration: 1,
          seq: 2,
        });
        expect(route2.size).toBe(0);

        // Arbitrary non-timestamp changing unstructured lines collapse to UNIDENTIFIED_GATE_FAILURE after 2 distinct open ones.
        const store2 = createFolderStore(
          path.join(root, "goal2"),
          undefined,
          {},
          undefined,
          path.join(root, "records2"),
        );
        await store2.ensureLayout();
        await store2.writeTask({
          slug: "fix-shell",
          title: "fix shell",
          kind: "development",
          flow: "implement-review",
          deps: [],
          relatedIntentSlugs: [],
          revision: 0,
          source: "test",
          body: "fix",
        });
        const shellCheck = (msg: string): CheckResult => ({
          name: "shell",
          ok: false,
          summary: "exit 1",
          output: msg,
          fingerprint: msg,
          details: { findingSource: "log" },
        });
        for (const [idx, msg] of [
          "err alpha",
          "err beta",
          "err gamma",
          "err delta",
        ].entries()) {
          const res = await evaluateTesterChecks(store2, [shellCheck(msg)], {
            iteration: 0,
            seq: idx + 1,
          });
          const items = res.get("shell") ?? [];
          if (items.length > 0) {
            await commitGateLedgerRoutes(
              store2,
              [
                {
                  identities: items,
                  owner: { kind: "task", id: "fix-shell" },
                },
              ],
              { seq: idx + 1, iteration: 0 },
            );
          }
        }
        const ledger2 = await readGateLedger(store2);
        expect(
          ledger2.entries.some(
            (e) => e.fingerprint === UNIDENTIFIED_GATE_FAILURE,
          ),
        ).toBe(true);
        // 5th distinct unstructured failure on the same gate is now suppressed by UNIDENTIFIED_GATE_FAILURE.
        const fifth = await evaluateTesterChecks(
          store2,
          [shellCheck("err epsilon")],
          { iteration: 1, seq: 5 },
        );
        expect(fifth.size).toBe(0);
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "suppresses re-routing within the same boundary even after explicit identity resolution",
    async () => {
      const root = makeTmp("factory-gate-ledger-boundary-");
      const goalDir = path.join(root, "goal");
      const recordsDir = path.join(root, "records");
      try {
        const store = createFolderStore(
          goalDir,
          undefined,
          {},
          undefined,
          recordsDir,
        );
        await store.ensureLayout();
        const checkA = makeSlowJunitCheck("e2e", [
          { id: "case-a", rule: "suite > case-a" },
        ]);
        const r1 = await evaluateTesterChecks(store, [checkA], {
          iteration: 3,
          seq: 10,
        });
        expect(r1.get("e2e")).toHaveLength(1);
        await commitGateLedgerRoutes(
          store,
          [
            {
              identities: r1.get("e2e") ?? [],
              owner: { kind: "concern", id: "c-e2e" },
            },
          ],
          { seq: 10, iteration: 3 },
        );
        await resolveGateLedgerIdentities(store, r1.get("e2e") ?? [], {
          seq: 10,
        });
        // Same boundary (iteration 3) does not re-route; next boundary (iteration 4) does.
        const sameBoundary = await evaluateTesterChecks(store, [checkA], {
          iteration: 3,
          seq: 11,
        });
        expect(sameBoundary.size).toBe(0);
        const nextBoundary = await evaluateTesterChecks(store, [checkA], {
          iteration: 4,
          seq: 12,
        });
        expect(nextBoundary.get("e2e")).toHaveLength(1);
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    },
    TEST_TIMEOUT_MS,
  );
});

describe("gate-identity-ledger: durable flaky debt owners", () => {
  async function openStore(prefix: string) {
    const root = makeTmp(prefix);
    const goalDir = path.join(root, "goal");
    const recordsDir = path.join(root, "records");
    const store = createFolderStore(
      goalDir,
      undefined,
      {},
      undefined,
      recordsDir,
    );
    await store.ensureLayout();
    return { root, store };
  }

  it("keeps independent owners for distinct keys whose long labels share a 200-char prefix", async () => {
    const { root, store } = await openStore("factory-gate-ledger-prefix-");
    try {
      const prefix = `suite > ${"shared-rule-name-".repeat(13)}`;
      const redA = makeSlowJunitCheck("tests", [
        { id: "case-a", rule: `${prefix} alpha` },
      ]);
      const redB = makeSlowJunitCheck("tests", [
        { id: "case-b", rule: `${prefix} beta` },
      ]);
      const idA = ledgerCheckIdentities(redA)[0]!;
      const idB = ledgerCheckIdentities(redB)[0]!;
      expect(idA.fingerprint).not.toBe(idB.fingerprint);
      expect(idA.label!.length).toBeGreaterThan(200);
      expect(idA.label!.slice(0, 200)).toBe(idB.label!.slice(0, 200));
      const meta = (slug: string) => ({
        meta: { iteration: 1, slug, round: 1 },
      });
      for (const identity of [idA, idB]) {
        await recordGateFlips(store, [identity], meta("task-a"));
        const second = await recordGateFlips(store, [identity], meta("task-b"));
        expect(second.quarantined).toHaveLength(1);
      }
      let ledger = await readGateLedger(store);
      const entry = (fingerprint: string) =>
        ledger.entries.find((e) => e.fingerprint === fingerprint);
      const entryA = entry(idA.fingerprint);
      const entryB = entry(idB.fingerprint);
      expect(entryA).toMatchObject({ state: "open", owner: { kind: "debt" } });
      expect(entryB).toMatchObject({ state: "open", owner: { kind: "debt" } });
      expect(entryA!.owner!.id).not.toBe(entryB!.owner!.id);
      await store.appendRecord(scriptMeta(2, "implement", { slug: "task-b" }), {
        ok: true,
        outcome: outcome({
          summary: "fixed A",
          debtClosed: [{ id: entryA!.owner!.id, reason: "fixed" }],
        }),
      });
      const rerouted = await evaluateTesterChecks(store, [redB], {
        iteration: 2,
        seq: 20,
      });
      expect(rerouted.size).toBe(0);
      ledger = await readGateLedger(store);
      expect(entry(idA.fingerprint)?.state).toBe("resolved");
      expect(entry(idB.fingerprint)).toMatchObject({
        state: "open",
        owner: { kind: "debt", id: entryB!.owner!.id },
      });
      const openAfter = partitionDebts(await store.listRecords()).open.map(
        (d) => d.id,
      );
      expect(openAfter).not.toContain(entryA!.owner!.id);
      expect(openAfter).toContain(entryB!.owner!.id);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("bounds noisy unstructured flips and grants the sentinel no owner or waiver", async () => {
    const { root, store } = await openStore("factory-gate-ledger-noisy-");
    try {
      const weak = (output: string): CheckResult => ({
        name: "shell",
        ok: false,
        summary: "exit 1",
        output,
        fingerprint: output,
        details: { findingSource: "log" },
      });
      const meta = { meta: { iteration: 1, slug: "task-a", round: 1 } };
      for (let i = 0; i < 8; i++) {
        const identity = ledgerCheckIdentities(weak(`err ${i}`))[0]!;
        const result = await recordGateFlips(store, [identity], meta);
        expect(result.quarantined).toEqual([]);
      }
      let ledger = await readGateLedger(store);
      expect(ledger.entries.length).toBeLessThanOrEqual(3);
      expect(ledger.entries.every((e) => e.owner?.kind !== "debt")).toBe(true);
      expect(ledger.entries.filter((e) => e.state === "open")).toEqual([]);
      const debts = async () =>
        (await store.listRecords()).filter((r) => r.step === "debt");
      expect(await debts()).toEqual([]);
      expect(partitionDebts(await store.listRecords()).open).toEqual([]);
      const silent = weak("2026-12-06T06:49:07.123Z");
      const sentinel = ledgerCheckIdentities(silent)[0]!;
      expect(sentinel.fingerprint).toBe(UNIDENTIFIED_GATE_FAILURE);
      for (let i = 0; i < 3; i++) {
        const result = await recordGateFlips(store, [sentinel], meta);
        expect(result.quarantined).toEqual([]);
      }
      ledger = await readGateLedger(store);
      expect(ledger.entries.filter((e) => e.state === "open")).toEqual([]);
      expect(await debts()).toEqual([]);
      const preexisting = await preexistingWithLedger(
        store,
        await store.listRecords(),
        new Set(),
      );
      expect(newGateFailures([weak("err 8")], preexisting)).toHaveLength(1);
      expect(newGateFailures([silent], preexisting)).toHaveLength(1);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("reattaches the durable debt owner after a failed ledger publish", async () => {
    const { root, store } = await openStore("factory-gate-ledger-publish-");
    try {
      const red = makeSlowJunitCheck("tests", [
        { id: "case-a", rule: "case-a" },
      ]);
      const [identity] = ledgerCheckIdentities(red);
      const meta = { meta: { iteration: 1, slug: "task-a", round: 1 } };
      await recordGateFlips(store, [identity!], meta);
      const writeFile = store.writeFile.bind(store);
      let failLedgerWrite = true;
      store.writeFile = async (rel, text) => {
        if (failLedgerWrite && rel === GATE_LEDGER_FILE) {
          failLedgerWrite = false;
          throw new Error("simulated ledger publish failure");
        }
        await writeFile(rel, text);
      };
      await expect(
        recordGateFlips(store, [identity!], {
          meta: { iteration: 1, slug: "task-b", round: 1 },
        }),
      ).rejects.toThrow("simulated ledger publish failure");
      const debts = async () =>
        (await store.listRecords()).filter((r) => r.step === "debt");
      const durable = await debts();
      expect(durable).toHaveLength(1);
      const debtId = durable[0]!.outcome!.concerns![0]!.id!;
      expect(
        (await readGateLedger(store)).entries.find(
          (e) => e.fingerprint === identity!.fingerprint,
        ),
      ).toMatchObject({ state: "resolved" });
      await recordGateFlips(store, [identity!], {
        meta: { iteration: 1, slug: "task-b", round: 1 },
      });
      expect(await debts()).toHaveLength(1);
      const ledger = await readGateLedger(store);
      expect(
        ledger.entries.find((e) => e.fingerprint === identity!.fingerprint),
      ).toMatchObject({ state: "open", owner: { kind: "debt", id: debtId } });
      expect(ledger.entries.filter((e) => e.state === "open")).toHaveLength(1);
      expect(
        partitionDebts(await store.listRecords()).open.map((d) => d.id),
      ).toEqual([debtId]);
      const known = await filterNewOrRegressedIdentities(store, [identity!], {
        iteration: 2,
      });
      expect(known.newOrRegressed).toEqual([]);
      expect(known.known).toHaveLength(1);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
