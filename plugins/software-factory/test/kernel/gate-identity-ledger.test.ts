import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { recordedConcernId } from "../../src/core/concerns.js";
import {
  commitGateLedgerRoutes,
  evaluateTesterChecks,
  GATE_LEDGER_FILE,
  readGateLedger,
  recordGoalGateRun,
} from "../../src/kernel/gate-identity-ledger.js";
import { scriptMeta } from "../../src/kernel/record.js";
import { createFolderStore } from "../../src/kernel/store.js";
import { makeTmp } from "../helpers/tmp.js";
import {
  makeSlowJunitCheck,
  slowGateConcern,
  TEST_TIMEOUT_MS,
} from "./gate-identity-ledger-helpers.js";
import { outcome } from "./test-env.js";

describe("gate-identity-ledger: persistence, replay dedupe, regression, and new fingerprints", () => {
  it(
    "replaying 20 identical slow-gate findings across launches routes once, routes once on regression, and routes a new fingerprint on the same gate",
    async () => {
      const root = makeTmp("factory-gate-ledger-20-");
      const goalDir = path.join(root, "goal");
      const recordsDir = path.join(root, "records");
      try {
        const initialStore = createFolderStore(
          goalDir,
          undefined,
          {},
          undefined,
          recordsDir,
        );
        await initialStore.ensureLayout();

        const concern = slowGateConcern("e2e");
        const concernId = recordedConcernId(concern);
        const checkA = makeSlowJunitCheck("e2e", [
          { id: "case-a", rule: "suite > case-a" },
        ]);

        let routedLaunches = 0;
        for (let launch = 1; launch <= 20; launch++) {
          // Re-open store each launch to prove persistence across launches.
          const store = createFolderStore(
            goalDir,
            undefined,
            {},
            undefined,
            recordsDir,
          );
          const toRoute = await evaluateTesterChecks(store, [checkA], {
            iteration: 0,
            seq: launch,
          });
          const items = toRoute.get("e2e") ?? [];
          if (items.length > 0) {
            routedLaunches += 1;
            await store.appendRecord(scriptMeta(0, "tester"), {
              ok: false,
              checks: [checkA],
              outcome: outcome({
                summary: "slow gate e2e red",
                concerns: [concern],
              }),
            });
            await commitGateLedgerRoutes(
              store,
              [
                {
                  identities: items,
                  owner: { kind: "concern", id: concernId },
                },
              ],
              { seq: launch, iteration: 0 },
            );
          }
        }

        expect(routedLaunches).toBe(1);
        const persisted = await readGateLedger(
          createFolderStore(goalDir, undefined, {}, undefined, recordsDir),
        );
        expect(persisted.entries).toHaveLength(1);
        expect(persisted.entries[0]).toMatchObject({
          gate: "e2e",
          state: "open",
          owner: { kind: "concern", id: concernId },
          routeCount: 1,
          seenCount: 20,
        });
        expect(fs.existsSync(path.join(goalDir, GATE_LEDGER_FILE))).toBe(true);

        // A new fingerprint on the same gate routes immediately while case-a is open.
        const storeNewFp = createFolderStore(
          goalDir,
          undefined,
          {},
          undefined,
          recordsDir,
        );
        const checkAB = makeSlowJunitCheck("e2e", [
          { id: "case-a", rule: "suite > case-a" },
          { id: "case-b", rule: "suite > case-b" },
        ]);
        const newFpRoute = await evaluateTesterChecks(storeNewFp, [checkAB], {
          iteration: 0,
          seq: 21,
        });
        const newItems = newFpRoute.get("e2e") ?? [];
        expect(newItems).toHaveLength(1);
        expect(newItems[0]?.label).toContain("case-b");
        await commitGateLedgerRoutes(
          storeNewFp,
          [{ identities: newItems, owner: { kind: "concern", id: concernId } }],
          { seq: 21, iteration: 0 },
        );

        // Resolving the identity (e.g. gate turns green) lets a subsequent regression route once.
        await recordGoalGateRun(
          storeNewFp,
          [
            {
              name: "e2e",
              ok: true,
              summary: "pass",
              output: "",
              fingerprint: "ok",
            },
          ],
          { source: "goal-head", seq: 22 },
        );
        const afterGreen = await readGateLedger(storeNewFp);
        expect(afterGreen.entries.every((e) => e.state === "resolved")).toBe(
          true,
        );

        const regressed = await evaluateTesterChecks(storeNewFp, [checkA], {
          iteration: 1,
          seq: 23,
        });
        const regressedItems = regressed.get("e2e") ?? [];
        expect(regressedItems).toHaveLength(1);
        await commitGateLedgerRoutes(
          storeNewFp,
          [
            {
              identities: regressedItems,
              owner: { kind: "concern", id: concernId },
            },
          ],
          { seq: 23, iteration: 1 },
        );

        // Repeating the regressed identity again does not re-route.
        const repeatAfterRegression = await evaluateTesterChecks(
          storeNewFp,
          [checkA],
          { iteration: 1, seq: 24 },
        );
        expect(repeatAfterRegression.size).toBe(0);
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "reconciles resolved planCheck concerns so re-failing routes once",
    async () => {
      const root = makeTmp("factory-gate-ledger-plancheck-");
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

        const concern = slowGateConcern("e2e");
        const concernId = recordedConcernId(concern);
        const checkA = makeSlowJunitCheck("e2e", [
          { id: "case-a", rule: "suite > case-a" },
        ]);

        const first = await evaluateTesterChecks(store, [checkA], {
          iteration: 0,
          seq: 1,
        });
        await store.appendRecord(scriptMeta(0, "tester"), {
          ok: false,
          checks: [checkA],
          outcome: outcome({ summary: "red", concerns: [concern] }),
        });
        await commitGateLedgerRoutes(
          store,
          [
            {
              identities: first.get("e2e") ?? [],
              owner: { kind: "concern", id: concernId },
            },
          ],
          { seq: 1, iteration: 0 },
        );

        // Plan check resolves the concern; the next failure regresses and routes once.
        await store.appendRecord(scriptMeta(1, "plancheck"), {
          ok: true,
          outcome: outcome({
            summary: "resolved",
            planCheck: {
              verdict: "progress",
              evidence: [],
              followUps: [],
              concerns: [{ id: concernId, action: "resolve", reason: "fixed" }],
            },
          }),
        });

        const second = await evaluateTesterChecks(store, [checkA], {
          iteration: 2,
          seq: 3,
        });
        expect(second.get("e2e")).toHaveLength(1);
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    },
    TEST_TIMEOUT_MS,
  );
});
