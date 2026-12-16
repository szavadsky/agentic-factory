/** The routed/no-entry/none gate-concern fixture for the gate-hold tests. */

import { makeFinding } from "../../src/core/checks/findings.js";
import type { CheckResult } from "../../src/core/checks/types.js";
import { recordedConcernId } from "../../src/core/concerns.js";
import { FakeHarness } from "../../src/harness/fake/index.js";
import { concernIdentitiesForRecord } from "../../src/kernel/concern-dispositions.js";
import {
  commitGateLedgerRoutes,
  evaluateTesterChecks,
  GATE_LEDGER_FILE,
  readGateLedger,
} from "../../src/kernel/gate-identity-ledger.js";
import { holdsDir } from "../../src/kernel/mailbox.js";
import { scriptMeta } from "../../src/kernel/record.js";
import { makeRuntime, setupFlowRepo } from "./s2-helpers.js";
import { outcome } from "./test-env.js";
import path from "node:path";

export type LedgerShape = "routed" | "no-entry" | "none";

/** A red slow gate raised as a tester concern, with the ledger shape under test: routed to the concern, a ledger without its entry, or no ledger file. */
export async function fixture(
  opts: { maxSeparateIterations?: number; ledger?: LedgerShape } = {},
) {
  // This fixture reads and writes records, tasks and mailbox files only:
  // a Git checkout and config commit would add nothing but host-latency spawns.
  const { repo, goal } = setupFlowRepo({ git: false });
  const harness = new FakeHarness({ id: "fake" });
  const runtime = await makeRuntime(
    repo,
    goal,
    { fake: harness },
    { prepareIntegrationCheckout: false },
  );
  runtime.configs.run.slowFastGate = {
    mode: "separate",
    ...(opts.maxSeparateIterations === undefined
      ? {}
      : { maxSeparateIterations: opts.maxSeparateIterations }),
  };
  const { store } = runtime;
  await store.appendRecord(scriptMeta(0, "slow-fast-mode"), {
    ok: true,
    slowFastMode: "separate",
  });
  const concern = {
    kind: "risk" as const,
    calibration: "architect" as const,
    text: "slow gate e2e is red",
    evidence: "e2e",
  };
  const redCheck: CheckResult = {
    name: "e2e",
    ok: false,
    summary: "1 failing: case-a",
    output: "",
    fingerprint: "fp-a",
    details: {
      findingSource: "report",
      findings: [
        makeFinding(
          {
            check: "e2e",
            tool: "junit",
            rule: "case-a",
            severity: "error",
            message: "boom",
          },
          "case-a",
        ),
      ],
    },
  };
  const toRoute = await evaluateTesterChecks(store, [redCheck], {
    iteration: 0,
    seq: 1,
  });
  await store.appendRecord(scriptMeta(0, "tester"), {
    ok: false,
    checks: [redCheck],
    outcome: outcome({ summary: "red", concerns: [concern] }),
  });
  const testerRecord = (await store.listRecords()).find(
    (r) => r.step === "tester",
  );
  const firstConcern = testerRecord?.outcome?.concerns?.[0];
  const gateIdentity =
    testerRecord && firstConcern
      ? (concernIdentitiesForRecord(testerRecord, firstConcern)[0] ?? "")
      : "";
  switch (opts.ledger ?? "routed") {
    case "routed":
      await commitGateLedgerRoutes(
        store,
        [
          {
            identities: toRoute.get("e2e") ?? [],
            owner: { kind: "concern", id: recordedConcernId(concern) },
          },
        ],
        { seq: 1, iteration: 0 },
      );
      break;
    case "no-entry":
      await commitGateLedgerRoutes(
        store,
        [
          {
            identities: [
              { gate: "unit", fingerprint: "fp-other", unstructured: false },
            ],
            owner: { kind: "concern", id: "unrelated-concern" },
          },
        ],
        { seq: 1, iteration: 0 },
      );
      break;
    case "none":
      break;
  }
  const rawLedger = await store.readFile(GATE_LEDGER_FILE);
  let ledgerGates: string[] = [];
  if (rawLedger !== null) {
    ledgerGates = (await readGateLedger(store)).entries.map(
      (entry) => entry.gate,
    );
  }
  const holdPath = path.join(holdsDir(store), `separate-${gateIdentity}.yaml`);
  return {
    repo,
    runtime,
    gateIdentity,
    holdPath,
    ledgerGates,
    redCheck,
    concern,
  };
}

export type Fixture = Awaited<ReturnType<typeof fixture>>;
