import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { makeFinding } from "../../src/core/checks/findings.js";
import type { CheckResult } from "../../src/core/checks/types.js";
import { recordedConcernId } from "../../src/core/concerns.js";
import { deriveConcerns } from "../../src/kernel/concern-dispositions.js";
import { openConcerns } from "../../src/kernel/context-pack.js";
import {
  commitGateLedgerRoutes,
  evaluateTesterChecks,
  readGateLedger,
  recordGoalGateRun,
} from "../../src/kernel/gate-identity-ledger.js";
import { scriptMeta } from "../../src/kernel/record.js";
import { createFolderStore } from "../../src/kernel/store.js";
import { makeTmp } from "../helpers/tmp.js";
import { outcome } from "./test-env.js";

const CLEANUP_CAUSE =
  "seam cleanup unresolved for seam s under /tmp/gate: process table unavailable or ownership unproven; no unproven group was signalled";

function cleanupCheck(name: string, ok: boolean, rule: string): CheckResult {
  const finding = makeFinding(
    {
      check: name,
      tool: "junit",
      file: "test/e2e.test.ts",
      rule,
      severity: "error",
      message: "failed",
    },
    rule,
  );
  return {
    name,
    ok,
    summary: ok ? "pass" : `1 failing: ${rule}`,
    output: "",
    fingerprint: `fp-${name}`,
    details: {
      kind: "infra",
      cause: CLEANUP_CAUSE,
      cleanup: { kind: "infra", cause: CLEANUP_CAUSE },
      ...(ok ? {} : { findings: [finding], findingSource: "report" }),
    },
  };
}

describe("gate-identity-ledger: unresolved seam cleanup", () => {
  it("neither passing nor failing cleanup checks resolve open gate identities", async () => {
    const root = makeTmp("factory-gate-ledger-cleanup-");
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
      const concern = {
        kind: "risk" as const,
        calibration: "architect" as const,
        text: "slow gate e2e is red",
        evidence: "e2e",
      };
      const seeded: CheckResult = {
        name: "e2e",
        ok: false,
        summary: "2 failing: suite > case-a, suite > case-b",
        output: "",
        fingerprint: "fp-seed",
        details: {
          findings: [
            makeFinding(
              {
                check: "e2e",
                tool: "junit",
                file: "test/e2e.test.ts",
                rule: "suite > case-a",
                severity: "error",
                message: "failed",
              },
              "case-a",
            ),
            makeFinding(
              {
                check: "e2e",
                tool: "junit",
                file: "test/e2e.test.ts",
                rule: "suite > case-b",
                severity: "error",
                message: "failed",
              },
              "case-b",
            ),
          ],
          findingSource: "report",
        },
      };
      const routed = await evaluateTesterChecks(store, [seeded], {
        iteration: 0,
        seq: 1,
      });
      const identities = routed.get("e2e") ?? [];
      expect(identities).toHaveLength(2);
      await commitGateLedgerRoutes(
        store,
        [
          {
            identities,
            owner: {
              kind: "concern",
              id: recordedConcernId(concern),
            },
          },
        ],
        { seq: 1, iteration: 0 },
      );
      await store.appendRecord(scriptMeta(0, "tester"), {
        ok: false,
        checks: [seeded],
        outcome: outcome({
          summary: "slow gate e2e red",
          concerns: [concern],
        }),
      });

      const openEntries = async () =>
        (await readGateLedger(store)).entries.filter(
          (entry) => entry.gate === "e2e" && entry.state === "open",
        );
      expect(await openEntries()).toHaveLength(2);

      const passing = cleanupCheck("e2e", true, "suite > case-a");
      const rerouted = await evaluateTesterChecks(store, [passing], {
        iteration: 0,
        seq: 2,
      });
      expect([...rerouted.keys()]).toEqual([]);
      await recordGoalGateRun(store, [passing], {
        source: "goal-head",
        seq: 2,
      });
      expect(await openEntries()).toHaveLength(2);

      await store.appendRecord(scriptMeta(1, "tester"), {
        ok: true,
        checks: [passing],
      });
      const records = await store.listRecords();
      const open = openConcerns(records).filter((c) => c.evidence === "e2e");
      expect(open.length).toBeGreaterThan(0);
      const { dispositions } = deriveConcerns(records);
      for (const c of open) expect(dispositions.get(c.id)).toBeUndefined();
      expect(await openEntries()).toHaveLength(2);

      const failing = cleanupCheck("e2e", false, "suite > case-a");
      await recordGoalGateRun(store, [failing], {
        source: "goal-head",
        seq: 3,
      });
      expect(await openEntries()).toHaveLength(2);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);
});
