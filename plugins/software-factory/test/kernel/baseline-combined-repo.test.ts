import { describe, expect, it } from "bun:test";
import type { CheckResult } from "../../src/core/checks/types.js";
import { removeTreeSync } from "../../src/core/fs-retry.js";
import {
  baselineVerdictNote,
  preexistingRed,
  recordedBaseGates,
} from "../../src/kernel/baseline.js";
import { newGateFailures } from "../../src/kernel/gates.js";
import {
  evaluateTesterChecks,
  readGateLedger,
  recordGoalGateRun,
} from "../../src/kernel/gate-identity-ledger.js";
import { scriptMeta } from "../../src/kernel/record.js";
import { createFolderStore } from "../../src/kernel/store.js";
import { makeTmp } from "../helpers/tmp.js";
import { script } from "./helpers.js";

function combinedRedCheck(
  name: string,
  output: string,
  repo?: string,
): CheckResult {
  return {
    name,
    ok: false,
    summary: "failed",
    output,
    fingerprint: `${name}:${output}`,
    details: { findingSource: "log" },
    ...(repo ? { repo } : {}),
  };
}

function passingCheck(name: string, repo?: string): CheckResult {
  return {
    name,
    ok: true,
    summary: "pass",
    output: "",
    fingerprint: `${name}:pass`,
    ...(repo ? { repo } : {}),
  };
}

async function openRepoStore(root: string) {
  const goalDir = `${root}/goal`;
  const store = createFolderStore(
    goalDir,
    undefined,
    {},
    undefined,
    `${root}/records`,
  );
  await store.ensureLayout();
  return store;
}

describe("combined-tree baseline inheritance across repos", () => {
  it("inherits a multi-repo baseline red on a repo-less check and keeps scoped checks repo-local", () => {
    const base = recordedBaseGates([
      script(1, {
        step: "baseline",
        actor: "script",
        base: "a1",
        repo: "r1",
        ok: false,
        checks: [combinedRedCheck("unit", "FAIL suite/a.test.ts")],
      }),
      script(2, {
        step: "baseline",
        actor: "script",
        base: "b1",
        repo: "r2",
        ok: true,
        checks: [],
      }),
    ])!;
    const pre = preexistingRed(base);
    const combined = combinedRedCheck("unit", "FAIL suite/a.test.ts");
    expect(newGateFailures([combined], pre)).toEqual([]);
    expect(
      newGateFailures(
        [combinedRedCheck("unit", "FAIL suite/a.test.ts", "r1")],
        pre,
      ),
    ).toEqual([]);
    expect(
      newGateFailures(
        [combinedRedCheck("unit", "FAIL suite/a.test.ts", "r2")],
        pre,
      ).map((check) => check.name),
    ).toEqual(["unit"]);

    const mixed = combinedRedCheck(
      "unit",
      "FAIL suite/a.test.ts\nFAIL suite/b.test.ts",
    );
    const charged = newGateFailures([mixed], pre);
    expect(charged).toEqual([mixed]);
    expect(
      baselineVerdictNote(base, [mixed], charged, pre, new Set()),
    ).toContain("mixes inherited red (trusted baseline a1)");
  });

  it("resolves repo-scoped baseline ledger entries on a combined passing run", async () => {
    const root = makeTmp("baseline-combined-ledger");
    try {
      const store = await openRepoStore(root);
      const red = combinedRedCheck("unit", "FAIL suite/a.test.ts");
      await store.appendRecord(
        { ...scriptMeta(1, "baseline"), base: "a1", repo: "r1" },
        { ok: false, checks: [red] },
      );
      await recordGoalGateRun(store, [red], {
        source: "baseline",
        ownerId: "a1",
        repo: "r1",
      });
      const before = await readGateLedger(store);
      expect(before.entries).toHaveLength(1);
      expect(before.entries[0]?.state).toBe("open");
      expect(before.entries[0]?.repo).toBe("r1");

      await recordGoalGateRun(store, [passingCheck("unit")], {
        source: "goal-head",
        seq: 2,
      });
      const after = await readGateLedger(store);
      expect(after.entries[0]?.state).toBe("resolved");

      await store.appendRecord(
        { ...scriptMeta(2, "baseline"), base: "a2", repo: "r2" },
        { ok: false, checks: [red] },
      );
      await recordGoalGateRun(store, [red], {
        source: "baseline",
        ownerId: "a2",
        repo: "r2",
      });
      const reopened = await readGateLedger(store);
      expect(reopened.entries.find((entry) => entry.repo === "r2")?.state).toBe(
        "open",
      );
      await evaluateTesterChecks(store, [passingCheck("unit")], { seq: 3 });
      const testerGreen = await readGateLedger(store);
      expect(
        testerGreen.entries.every((entry) => entry.state === "resolved"),
      ).toBe(true);
    } finally {
      removeTreeSync(root);
    }
  });

  it("keeps a repo-named passing run from resolving another repo's ledger entry", async () => {
    const root = makeTmp("baseline-repo-scoped-ledger");
    try {
      const store = await openRepoStore(root);
      const red = combinedRedCheck("unit", "FAIL suite/a.test.ts");
      await store.appendRecord(
        { ...scriptMeta(1, "baseline"), base: "a1", repo: "r1" },
        { ok: false, checks: [red] },
      );
      await store.appendRecord(
        { ...scriptMeta(2, "baseline"), base: "b1", repo: "r2" },
        { ok: false, checks: [red] },
      );
      await recordGoalGateRun(store, [red], {
        source: "baseline",
        ownerId: "a1",
        repo: "r1",
      });
      await recordGoalGateRun(store, [red], {
        source: "baseline",
        ownerId: "b1",
        repo: "r2",
      });
      await recordGoalGateRun(store, [passingCheck("unit", "r1")], {
        source: "goal-head",
        seq: 3,
      });
      const ledger = await readGateLedger(store);
      expect(ledger.entries.map((entry) => [entry.repo, entry.state])).toEqual([
        ["r1", "resolved"],
        ["r2", "open"],
      ]);
    } finally {
      removeTreeSync(root);
    }
  });
});
