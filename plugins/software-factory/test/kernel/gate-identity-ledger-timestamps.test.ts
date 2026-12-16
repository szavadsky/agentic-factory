import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { makeFinding } from "../../src/core/checks/findings.js";
import type { CheckResult } from "../../src/core/checks/types.js";
import { recordedConcernId } from "../../src/core/concerns.js";
import {
  commitGateLedgerRoutes,
  evaluateTesterChecks,
  ledgerCheckIdentities,
  readGateLedger,
  resolveGateLedgerIdentities,
} from "../../src/kernel/gate-identity-ledger.js";
import { UNIDENTIFIED_GATE_FAILURE } from "../../src/kernel/gates.js";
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
