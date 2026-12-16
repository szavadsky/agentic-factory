import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { makeFinding } from "../../src/core/checks/findings.js";
import type { CheckResult } from "../../src/core/checks/types.js";
import { recordedConcernId } from "../../src/core/concerns.js";
import {
  commitGateLedgerRoutes,
  evaluateTesterChecks,
  GATE_LEDGER_FILE,
  ledgerCheckIdentities,
  readGateLedger,
  recordGoalGateRun,
  resolveGateLedgerIdentities,
} from "../../src/kernel/gate-identity-ledger.js";
import { UNIDENTIFIED_GATE_FAILURE } from "../../src/kernel/gates.js";
import { scriptMeta } from "../../src/kernel/record.js";
import { createFolderStore } from "../../src/kernel/store.js";
import type { Concern } from "../../src/kernel/types.js";
import { makeTmp } from "../helpers/tmp.js";
import { outcome } from "./test-env.js";

// Per-test budget scaled to this host's spawn latency (~1.3 s idle, ~10 s
// loaded under antivirus): the 20-launch replay and sibling scenarios took
// 6.6-8.9 s alone on the loaded host, over bun's 5 s default and near the
// gate's 20 s bound under parallel slots. 120 s stays bounded for a true hang.
const TEST_TIMEOUT_MS = 120_000;

function makeSlowJunitCheck(
  gate: string,
  cases: Array<{ id: string; rule: string; message?: string }>,
): CheckResult {
  const findings = cases.map((c) =>
    makeFinding(
      {
        check: gate,
        tool: "junit",
        file: "test/e2e.test.ts",
        rule: c.rule,
        severity: "error",
        message: c.message ?? "failed",
      },
      c.id,
    ),
  );
  return {
    name: gate,
    ok: false,
    summary: `${findings.length} failing: ${cases.map((c) => c.rule).join(", ")}`,
    output: "",
    fingerprint: `check-${gate}`,
    details: { findings, findingSource: "report" },
  };
}

function slowGateConcern(gate: string): Concern {
  return {
    kind: "risk",
    calibration: "architect",
    text: `slow gate ${gate} is red`,
    evidence: gate,
  };
}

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
