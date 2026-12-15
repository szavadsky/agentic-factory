import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import type { CheckResult } from "../../src/core/checks/types.js";
import { recordedConcernId } from "../../src/core/concerns.js";
import {
  commitGateLedgerRoutes,
  evaluateTesterChecks,
  readGateLedger,
  recordGoalGateRun,
} from "../../src/kernel/gate-identity-ledger.js";
import { loadReconciledLedger } from "../../src/kernel/gate-identity-ledger-store.js";
import { scriptMeta } from "../../src/kernel/record.js";
import { createFolderStore } from "../../src/kernel/store.js";
import type { Concern } from "../../src/kernel/types.js";
import { makeTmp } from "../helpers/tmp.js";
import { outcome } from "./test-env.js";

describe("gate-identity-ledger: holds read failures", () => {
  it("a failing holds read surfaces instead of resolving or re-routing", async () => {
    const root = makeTmp("factory-gate-ledger-holds-fail-");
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

      const concern: Concern = {
        kind: "risk",
        calibration: "architect",
        text: "slow gate e2e is red",
        evidence: "e2e",
      };
      const concernId = recordedConcernId(concern);
      const checkA: CheckResult = {
        name: "e2e",
        ok: false,
        summary: "exit 1",
        output: "boom",
        fingerprint: "fp-boom",
        details: { findingSource: "log" },
      };

      const first = await evaluateTesterChecks(store, [checkA], {
        iteration: 0,
        seq: 1,
      });
      expect(first.get("e2e")).toHaveLength(1);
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
      const before = await readGateLedger(store);
      expect(before.entries).toHaveLength(1);

      // A file where the holds directory belongs makes every holds read fail.
      const holdsPath = path.join(goalDir, "mailbox", "holds");
      fs.rmSync(holdsPath, { recursive: true, force: true });
      fs.writeFileSync(holdsPath, "not a directory\n", "utf8");

      await expect(loadReconciledLedger(store)).rejects.toThrow(/ENOTDIR/);
      await expect(
        evaluateTesterChecks(store, [checkA], { iteration: 0, seq: 2 }),
      ).rejects.toThrow(/ENOTDIR/);
      await expect(
        recordGoalGateRun(
          store,
          [
            {
              name: "e2e",
              ok: true,
              summary: "pass",
              output: "",
              fingerprint: "ok",
            },
          ],
          { source: "goal-head", seq: 2 },
        ),
      ).rejects.toThrow(/ENOTDIR/);

      // Nothing was persisted on the failed reads: no resolve, no re-route.
      expect(await readGateLedger(store)).toEqual(before);

      // Repairing the mailbox restores behavior; the known identity stays suppressed.
      fs.rmSync(holdsPath, { force: true });
      const repeat = await evaluateTesterChecks(store, [checkA], {
        iteration: 0,
        seq: 3,
      });
      expect(repeat.size).toBe(0);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
