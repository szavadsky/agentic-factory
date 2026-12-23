import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { consultCheckReds } from "../../src/kernel/dev-cicd-ledger.js";
import {
  commitGateLedgerRoutes,
  evaluateTesterChecks,
  ledgerCheckIdentities,
  preexistingWithLedger,
  readGateLedger,
  recordGateFlips,
  recordGoalGateRun,
} from "../../src/kernel/gate-identity-ledger.js";
import { newGateFailures } from "../../src/kernel/gates.js";
import { rerunGateSubset } from "../../src/kernel/infra-verdict.js";
import type { KernelRuntime, TaskFile } from "../../src/kernel/types.js";
import { makeTmp } from "../helpers/tmp.js";
import { makeRuntime } from "./flaky-quarantine-setup.js";
import { completeCheck } from "./gate-identity-replay-guards-helpers.js";
import { task } from "./helpers.js";

const red = completeCheck("tests", "building\nlinking\nFAIL case-x");
const otherRed = completeCheck("tests", "building\nlinking\nFAIL case-y");

async function withRuntime(
  run: (runtime: KernelRuntime, root: string) => Promise<void>,
): Promise<void> {
  const root = makeTmp("factory-flaky-output-");
  try {
    const runtime = makeRuntime(
      root,
      path.join(root, "goal"),
      path.join(root, "records"),
      [{ id: "tests", command: "exit 0" }],
    );
    await runtime.store.ensureLayout();
    await run(runtime, root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

async function debtConcerns(runtime: KernelRuntime) {
  return (await runtime.store.listRecords())
    .filter((record) => record.step === "debt")
    .flatMap((record) => record.outcome?.concerns ?? []);
}

async function openEntries(runtime: KernelRuntime) {
  return (await readGateLedger(runtime.store)).entries.filter(
    (entry) => entry.state === "open",
  );
}

async function flipTwice(runtime: KernelRuntime): Promise<void> {
  for (const slug of ["task-a", "task-b"]) {
    await recordGateFlips(runtime.store, ledgerCheckIdentities(red), {
      meta: { iteration: 1, slug, round: 1 },
    });
  }
}

describe("flaky-quarantine: multi-line exit-only reds", () => {
  it("quarantines the whole output once and shields only its repeat", async () => {
    await withRuntime(async (runtime, root) => {
      for (const slug of ["task-a", "task-b"]) {
        const [rerun] = await rerunGateSubset(
          runtime,
          root,
          `tree-${slug}`,
          [red],
          new Set(["tests"]),
          { meta: { iteration: 1, slug, round: 1 } },
        );
        expect(rerun!.ok).toBe(true);
      }
      const concerns = await debtConcerns(runtime);
      expect(concerns).toHaveLength(1);
      const open = await openEntries(runtime);
      expect(open).toHaveLength(1);
      expect(open[0]).toMatchObject({
        gate: "tests",
        flipCount: 2,
        owner: { kind: "debt", id: concerns[0]!.id! },
      });

      const charged = async (check: typeof red, forTask: TaskFile) =>
        newGateFailures(
          [check],
          await preexistingWithLedger(
            runtime.store,
            await runtime.store.listRecords(),
            new Set(),
            { task: forTask },
          ),
        ).length;
      const bystander = task("task-c");
      const interleaved = completeCheck(
        "tests",
        "linking\nbuilding\nFAIL case-x",
      );
      expect(await charged(red, bystander)).toBe(0);
      expect(await charged(interleaved, bystander)).toBe(0);
      expect(await charged(otherRed, bystander)).toBe(1);
      const progressOnly = completeCheck("tests", "building\nlinking");
      expect(await charged(progressOnly, bystander)).toBe(1);

      const repair = task("repair-flaky", { fixes: [concerns[0]!.id!] });
      await runtime.store.writeTask(repair);
      expect(await charged(red, repair)).toBe(1);
    });
  });

  it("keeps tester, CI/CD and baseline runs from routing the quarantined output again", async () => {
    await withRuntime(async (runtime) => {
      await flipTwice(runtime);
      const quarantined = await openEntries(runtime);
      expect(quarantined).toHaveLength(1);

      const tester = async (check: typeof red) =>
        (await evaluateTesterChecks(runtime.store, [check], { iteration: 2 }))
          .size;
      expect(await tester(red)).toBe(0);
      expect(await consultCheckReds(runtime, [red], 2)).toEqual([]);
      await recordGoalGateRun(runtime.store, [red], {
        source: "baseline",
        ownerId: "baseline-1",
      });
      expect((await openEntries(runtime)).map((e) => e.fingerprint)).toEqual(
        quarantined.map((e) => e.fingerprint),
      );

      expect(await tester(otherRed)).toBe(1);
      expect(await consultCheckReds(runtime, [otherRed], 2)).not.toEqual([]);
    });
  });

  it("never quarantines output that changes on every flip", async () => {
    await withRuntime(async (runtime) => {
      for (let i = 0; i < 6; i++) {
        const noisy = completeCheck("tests", `building\nworker w${i} died`);
        await recordGateFlips(runtime.store, ledgerCheckIdentities(noisy), {
          meta: { iteration: 1, slug: "task-a", round: 1 },
        });
      }
      expect(await debtConcerns(runtime)).toEqual([]);
      const { entries } = await readGateLedger(runtime.store);
      expect(entries.length).toBeLessThanOrEqual(3);
    });
  });

  it("opens no debt for a flip whose lines a repair task already owns", async () => {
    await withRuntime(async (runtime) => {
      await runtime.store.writeTask(task("repair"));
      await commitGateLedgerRoutes(
        runtime.store,
        [
          {
            identities: ledgerCheckIdentities(red),
            owner: { kind: "task", id: "repair" },
          },
        ],
        { seq: 1, iteration: 1 },
      );
      await flipTwice(runtime);
      expect(await debtConcerns(runtime)).toEqual([]);
      const open = await openEntries(runtime);
      expect(open).toHaveLength(3);
      expect(open.every((entry) => entry.owner?.id === "repair")).toBe(true);
    });
  });
});
