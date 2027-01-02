import { describe, expect, it } from "bun:test";
import path from "node:path";
import type { CheckResult } from "../../src/core/checks/types.js";
import {
  acquireLease,
  readLeaseStoreStatus,
  tryAcquireLease,
} from "../../src/core/lease-store.js";
import { FakeHarness } from "../../src/harness/fake/index.js";
import { execute } from "../../src/kernel/infra-handling-execute.js";
import type { ApplyOptions } from "../../src/kernel/infra-handling-types.js";
import { semaphoreSnapshotAcrossReload } from "../../src/kernel/semaphores.js";
import type { ConfigBundle } from "../../src/kernel/types.js";
import {
  claimMergeScratchSlot,
  MERGE_SCRATCH_SLOTS,
  releaseMergeScratchSlot,
} from "../../src/kernel/worktree/merge-slots.js";
import { withLeaseDb } from "../helpers/lease-process.js";
import { makeTmp } from "../helpers/tmp.js";
import { cleanupFlowRepo, makeRuntime, setupFlowRepo } from "./s2-helpers.js";

function bundleWith(semaphores: { name: string; max: number }[]): ConfigBundle {
  return {
    repo: { semaphores },
    process: {},
    run: {},
  } as unknown as ConfigBundle;
}

describe("semaphore maxima across config reload", () => {
  it("reports the maxima before and after a loadable reload", () => {
    const before = bundleWith([{ name: "tests-gate", max: 2 }]);
    const after = bundleWith([
      { name: "tests-gate", max: 1 },
      { name: "new-sem", max: 3 },
    ]);
    const snapshot = semaphoreSnapshotAcrossReload(before, after);
    expect(snapshot.before["tests-gate"]).toBe(2);
    expect(snapshot.after["tests-gate"]).toBe(1);
    expect(snapshot.after["new-sem"]).toBe(3);
  });

  it("refuses a reload whose declarations conflict across layers", () => {
    const before = bundleWith([{ name: "tests-gate", max: 2 }]);
    const after = {
      repo: { semaphores: [{ name: "tests-gate", max: 1 }] },
      process: {},
      run: { semaphores: [{ name: "tests-gate", max: 3 }] },
    } as unknown as ConfigBundle;
    expect(() => semaphoreSnapshotAcrossReload(before, after)).toThrow(
      /declared with max 3/,
    );
  });

  it("keeps a live store lease binding across an infra retry config reload", async () => {
    const { repo, goal } = setupFlowRepo({
      gates: [{ id: "tests", command: "exit 0" }],
    });
    const runtime = await makeRuntime(repo, goal, {
      fake: new FakeHarness({ id: "fake" }),
    });
    const dbPath = path.join(repo.dir, "leases.sqlite");
    const request = {
      semaphores: [{ name: "overall", max: 1, declaredIn: "run.yaml" }],
      priority: 0,
      waitLimitMs: 5000,
    };
    const red: CheckResult = {
      name: "tests",
      ok: false,
      summary: "timeout",
      output: "",
      fingerprint: "timeout",
    };
    await withLeaseDb(dbPath, async () => {
      const hold = await acquireLease(request, { dbPath });
      try {
        const result = await execute(
          {
            runtime,
            iteration: 1,
            source: "checks",
            slug: "a",
            worktree: runtime.paths.goalCheckout,
            checks: [red],
            red: [red],
            incident: { verdict: "infra", handling: "retry" },
            preexisting: new Set<string>(),
          } as unknown as ApplyOptions,
          { handling: "retry" },
          ["tests"],
          [],
        );
        expect(result.infra).toBeUndefined();
        expect(
          readLeaseStoreStatus({ dbPath }).holds.flatMap((entry) =>
            entry.semaphores.map((sem) => sem.name),
          ),
        ).toEqual(["overall"]);
        expect(await tryAcquireLease(request, { dbPath })).toBeUndefined();
      } finally {
        await hold.release();
        cleanupFlowRepo(repo);
      }
    });
  });
});

describe("merge scratch slots", () => {
  it("bounds concurrent preparations and hands released slots to waiters FIFO", async () => {
    const root = makeTmp("merge-slots-");
    const runtime = {
      paths: {
        goalDir: path.join(root, "goal"),
        goalCheckout: path.join(root, "goal", "checkout"),
      },
    } as unknown as Parameters<typeof claimMergeScratchSlot>[0];
    const claimed: Awaited<ReturnType<typeof claimMergeScratchSlot>>[] = [];
    for (let i = 0; i < MERGE_SCRATCH_SLOTS; i++) {
      claimed.push(await claimMergeScratchSlot(runtime));
    }
    expect(new Set(claimed.map((lease) => lease.slot)).size).toBe(
      MERGE_SCRATCH_SLOTS,
    );

    let thirdResolved = false;
    const third = claimMergeScratchSlot(runtime).then((lease) => {
      thirdResolved = true;
      return lease;
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(thirdResolved).toBe(false);

    releaseMergeScratchSlot(runtime, claimed[0]!);
    const thirdLease = await third;
    expect(thirdLease).not.toBe(claimed[0]!);
    expect(thirdLease.slot).toBe(claimed[0]!.slot);
    // Ownership: `thirdLease` now holds the slot formerly held by the old
    // claimed[0] lease, and the initial claimants still hold claimed[1..].
    // A double release of the old claimed[0] lease is a no-op for a slot
    // held by a waiter: it must not hand the slot to a fourth claimant
    // while `thirdLease` still holds it.
    releaseMergeScratchSlot(runtime, claimed[0]!);
    let fourthResolved = false;
    const fourth = claimMergeScratchSlot(runtime).then((lease) => {
      fourthResolved = true;
      return lease;
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(fourthResolved).toBe(false);
    // The waiter's own release hands its slot to the fourth claimant.
    releaseMergeScratchSlot(runtime, thirdLease);
    const fourthLease = await fourth;
    expect(fourthLease).not.toBe(thirdLease);
    expect(fourthLease.slot).toBe(thirdLease.slot);
    // Ownership: the fourth claimant now holds the slot formerly held by
    // thirdLease, and the initial claimants still hold claimed[1..].
    // Releasing the fourth lease and claimed[1] restores both slots.
    releaseMergeScratchSlot(runtime, fourthLease);
    releaseMergeScratchSlot(runtime, claimed[1]!);
    const freshFirst = await claimMergeScratchSlot(runtime);
    const freshSecond = await claimMergeScratchSlot(runtime);
    expect(freshFirst).not.toBe(freshSecond);
    expect(new Set([freshFirst.slot, freshSecond.slot])).toEqual(
      new Set([claimed[0]!.slot, claimed[1]!.slot]),
    );
    releaseMergeScratchSlot(runtime, freshFirst);
    releaseMergeScratchSlot(runtime, freshSecond);
  });
});
