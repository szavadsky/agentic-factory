import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import type { CheckResult } from "../../src/core/checks/types.js";
import { removeTreeSync } from "../../src/core/fs-retry.js";
import {
  GATE_LEDGER_FILE,
  ledgerCheckIdentities,
  preexistingWithLedger,
} from "../../src/kernel/gate-identity-ledger.js";
import { newGateFailures } from "../../src/kernel/gates.js";
import { scriptMeta } from "../../src/kernel/record.js";
import { stewardCandidates } from "../../src/kernel/steward/candidates.js";
import type { State } from "../../src/kernel/types.js";
import { makeTmp } from "../helpers/tmp.js";
import { junitCheck, makeRuntime } from "./flaky-quarantine-setup.js";
import { cause, rec, script, task } from "./helpers.js";
import { UNIDENTIFIED_GATE_FAILURE } from "../../src/kernel/gate-predicates.js";

describe("flaky-quarantine: legacy identity-less entries are inert", () => {
  it("an open identity-less entry on disk shields neither path, while an identified entry still shields", async () => {
    const root = makeTmp("factory-flaky-legacy-");
    const goalDir = path.join(root, "goal");
    const recordsDir = path.join(root, "records");
    try {
      const runtime = makeRuntime(root, goalDir, recordsDir);
      await runtime.store.ensureLayout();
      await runtime.store.writeTask(task("task-a"));

      // An open debt record, so reconcile keeps both seeded entries open:
      // the identity-less one must be inert in the merge itself.
      const appended = await runtime.store.appendRecord(scriptMeta(1, "debt"), {
        ok: true,
        outcome: {
          status: "done",
          summary: "quarantined 1 flaky gate identity as debt",
          concerns: [
            {
              kind: "debt",
              text: "flaky gate quarantined until fixed",
              evidence: "tests",
            },
          ],
          forward: [],
        },
      });
      const stored = (await runtime.store.listRecords()).find(
        (r) => r.seq === appended.seq,
      );
      const debtId = stored?.outcome?.concerns?.[0]?.id;
      expect(debtId).toBeDefined();

      const identifiedCheck = junitCheck("tests", "case-a", "case-a");
      const identified = ledgerCheckIdentities(identifiedCheck)[0]!;
      const silentCheck: CheckResult = {
        name: "tests",
        ok: false,
        summary: "exit 1",
        output: "",
        fingerprint: "tests",
      };
      const at = "2026-01-01T00:00:00.000Z";
      fs.writeFileSync(
        path.join(goalDir, GATE_LEDGER_FILE),
        `${JSON.stringify(
          {
            version: 1,
            entries: [
              {
                gate: "tests",
                fingerprint: UNIDENTIFIED_GATE_FAILURE,
                state: "open",
                owner: { kind: "debt", id: debtId! },
                unstructured: true,
                firstSeenAt: at,
                lastSeenAt: at,
                routeCount: 1,
                seenCount: 2,
              },
              {
                gate: "tests",
                fingerprint: identified.fingerprint,
                state: "open",
                owner: { kind: "debt", id: debtId! },
                label: identified.label,
                firstSeenAt: at,
                lastSeenAt: at,
                routeCount: 1,
                seenCount: 2,
              },
            ],
          },
          null,
          2,
        )}\n`,
      );

      // Async path: the reconciled pre-existing set charges the silent red
      // and shields the identified one under the same open debt.
      const preexisting = await preexistingWithLedger(
        runtime.store,
        await runtime.store.listRecords(),
        new Set(),
      );
      expect(newGateFailures([silentCheck], preexisting)).toHaveLength(1);
      expect(newGateFailures([identifiedCheck], preexisting)).toEqual([]);

      // Steward path: raw ledger, no reconcile. The silent red becomes a
      // candidate; the identified red stays shielded.
      const state: State = {
        goal: "active",
        iteration: 1,
        terminal: false,
        interrupted: false,
        epics: {},
        tasks: {
          alpha: {
            status: "parked",
            cause: cause("gates: tests"),
            turns: 3,
            round: 1,
            launches: {},
            kind: "development",
            flow: "implement-review",
            phase: "parked",
          },
        },
      };
      const candidatesFor = (gate: CheckResult) =>
        stewardCandidates(
          [task("alpha")],
          state,
          new Set(),
          undefined,
          [
            script(1, {
              slug: "alpha",
              step: "baseline",
              base: "base1",
              ok: true,
              checks: [
                {
                  name: "tests",
                  ok: true,
                  summary: "pass",
                  output: "",
                  fingerprint: "tests",
                },
              ],
            }),
            rec(3, { slug: "alpha", step: "implement", commit: "c1" }),
            script(6, {
              slug: "alpha",
              step: "merge-checks",
              ok: false,
              checks: [gate],
            }),
          ],
          runtime.store,
        );
      expect(candidatesFor(silentCheck).map((c) => [c.slug, c.kind])).toEqual([
        ["alpha", "red-after-merge"],
      ]);
      expect(candidatesFor(identifiedCheck)).toEqual([]);
    } finally {
      removeTreeSync(root);
    }
  });
});
