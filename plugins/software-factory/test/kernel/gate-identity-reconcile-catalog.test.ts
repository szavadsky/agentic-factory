import { describe, expect, it } from "bun:test";
import type { CheckResult } from "../../src/core/checks/types.js";
import {
  DEV_PIPELINE_STEP,
  type DevCicdGateCatalog,
} from "../../src/kernel/dev-cicd-types.js";
import { reconcileGateLedger } from "../../src/kernel/gate-identity-ledger-reconcile.js";
import type { GateIdentityLedger } from "../../src/kernel/gate-identity-ledger-types.js";
import type { StepRecord } from "../../src/kernel/types.js";
import { rec, script, task } from "./helpers.js";
import { outcome } from "./test-env.js";

const CATALOG: DevCicdGateCatalog = {
  gates: [
    { id: "tests", command: "bun test" },
    { id: "e2e", command: "bun run e2e" },
  ],
  fallbackGate: { id: "tests", command: "bun test" },
};

function raise(seq: number, summary: string, evidence: string): StepRecord {
  return rec(seq, {
    slug: "dev-1",
    step: "implement",
    outcome: outcome({
      ending: { ending: "integrate" },
      cicdConcern: { kind: "failing", summary, evidence },
    }),
  });
}

function pipelineVerdict(seq: number, concernSeq: number): StepRecord {
  return script(seq, {
    slug: "dev-1",
    step: DEV_PIPELINE_STEP,
    ok: true,
    cicdPipeline: {
      concernSeq,
      kind: "failing",
      outcome: "cannot close",
      summary: "dev-pipeline could not run: command timed out",
      worktree: "/tmp/wt/dev-1",
      couldNotStart: true,
    },
  });
}

function greenTests(seq: number): StepRecord {
  const check: CheckResult = {
    name: "tests",
    fingerprint: "tests",
    ok: true,
    summary: "pass",
    output: "",
  };
  return script(seq, {
    slug: "dev-1",
    step: "tester",
    ok: true,
    checks: [check],
  });
}

function ledger(): GateIdentityLedger {
  return {
    version: 1,
    entries: [
      {
        gate: "tests",
        fingerprint: "legacy-entry",
        state: "open",
        owner: { kind: "concern", id: "cicd:1" },
        firstSeenAt: "2026-01-01T00:00:00.000Z",
        lastSeenAt: "2026-01-01T00:00:00.000Z",
        lastRoutedSeq: 1,
        routeCount: 1,
        seenCount: 1,
      },
    ],
  };
}

describe("gate ledger reconcile with a repo gate catalog", () => {
  it("keeps a bare-named e2e incident open when only the tests gate is green", () => {
    const summary = "e2e suite broken on goal branch";
    const evidence = "playwright exited 1";
    const records = [
      raise(1, summary, evidence),
      pipelineVerdict(2, 1),
      greenTests(3),
      raise(4, summary, evidence),
    ];
    const reconciled = reconcileGateLedger(ledger(), {
      records,
      tasks: [task("dev-1")],
      holds: [],
      skips: [],
      gateCatalog: CATALOG,
      now: "2026-01-02T00:00:00.000Z",
    });
    expect(reconciled.entries[0]?.state).toBe("open");
    expect(reconciled.entries[0]?.owner).toEqual({
      kind: "concern",
      id: "cicd:1",
    });
  });

  it("resolves an output-prefixed incident after a matching green tests run", () => {
    const records = [
      raise(1, "output: goal-branch suite broken", "output:\nboom on main"),
      pipelineVerdict(2, 1),
      greenTests(3),
    ];
    const ctx = {
      records,
      tasks: [task("dev-1")],
      holds: [],
      skips: [],
      now: "2026-01-02T00:00:00.000Z",
    };
    const withCatalog = reconcileGateLedger(ledger(), {
      ...ctx,
      gateCatalog: CATALOG,
    });
    expect(withCatalog.entries[0]?.state).toBe("resolved");

    const withoutCatalog = reconcileGateLedger(ledger(), ctx);
    expect(withoutCatalog.entries[0]?.state).toBe("open");
  });
});
