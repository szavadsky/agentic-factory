import { describe, expect, it } from "bun:test";
import path from "node:path";
import type { CheckResult } from "../../src/core/checks/types.js";
import { AcquireTimeoutError, Semaphores } from "../../src/core/semaphores.js";
import { FakeHarness } from "../../src/harness/fake/index.js";
import { runDeclaredGate } from "../../src/kernel/gates.js";
import { execute } from "../../src/kernel/infra-handling-execute.js";
import type { ApplyOptions } from "../../src/kernel/infra-handling-types.js";
import {
  carrySemaphoresAcrossReload,
  semaphoresFor,
} from "../../src/kernel/semaphores.js";
import type { ConfigBundle, GateConfig } from "../../src/kernel/types.js";
import {
  claimMergeScratchSlot,
  MERGE_SCRATCH_SLOTS,
  releaseMergeScratchSlot,
} from "../../src/kernel/worktree/merge-slots.js";
import { makeTmp } from "../helpers/tmp.js";
import { cleanupFlowRepo, makeRuntime, setupFlowRepo } from "./s2-helpers.js";

function bundleWith(semaphores: { name: string; max: number }[]): ConfigBundle {
  return {
    repo: { semaphores },
    process: {},
    run: {},
  } as unknown as ConfigBundle;
}

describe("semaphore retune across config reload", () => {
  it("keeps live holders counting when maxima are lowered in place", async () => {
    const semaphores = new Semaphores([
      { name: "tests-gate", max: 2 },
      { name: "other", max: 1 },
    ]);
    const first = await semaphores.acquire(["tests-gate"]);
    const second = await semaphores.acquire(["tests-gate"]);

    semaphores.retune([{ name: "tests-gate", max: 1 }]);

    // In-use counts above the lowered max drain naturally: no new grant
    // until holders release down to the new limit.
    expect(semaphores.held("tests-gate")).toBe(2);
    expect(semaphores.limit("tests-gate")).toBe(1);
    expect(semaphores.tryAcquire(["tests-gate"])).toBeUndefined();
    first();
    expect(semaphores.tryAcquire(["tests-gate"])).toBeUndefined();
    second();
    const third = semaphores.tryAcquire(["tests-gate"]);
    expect(third).toBeDefined();
    third?.();
    // A name no longer declared keeps its last max so its holders drain.
    expect(semaphores.limit("other")).toBe(1);
  });

  it("carries the live pool across a reload instead of minting a fresh one", async () => {
    const before = bundleWith([{ name: "tests-gate", max: 2 }]);
    const after = bundleWith([
      { name: "tests-gate", max: 1 },
      { name: "new-sem", max: 3 },
    ]);
    const pool = semaphoresFor(before);
    const held = await pool.acquire(["tests-gate"]);

    const snapshot = carrySemaphoresAcrossReload(before, after);

    expect(snapshot.before["tests-gate"]).toBe(2);
    expect(snapshot.after["tests-gate"]).toBe(1);
    expect(snapshot.after["new-sem"]).toBe(3);
    // Same pool object: the live holder still counts against the new max,
    // so the cap is not silently raised by the reload.
    expect(semaphoresFor(after)).toBe(pool);
    expect(pool.held("tests-gate")).toBe(1);
    expect(pool.limit("tests-gate")).toBe(1);
    expect(pool.limit("new-sem")).toBe(3);
    expect(pool.tryAcquire(["tests-gate"])).toBeUndefined();
    held();
    expect(pool.tryAcquire(["tests-gate"])).toBeDefined();
  });

  it("mints the new maxima when no pool existed before the reload", () => {
    const before = bundleWith([{ name: "tests-gate", max: 2 }]);
    const after = bundleWith([{ name: "tests-gate", max: 5 }]);
    carrySemaphoresAcrossReload(before, after);
    expect(semaphoresFor(after).limit("tests-gate")).toBe(5);
  });

  it("keeps live holders counting across an infra retry config reload", async () => {
    const { repo, goal } = setupFlowRepo({
      gates: [{ id: "tests", command: "exit 0" }],
    });
    const runtime = await makeRuntime(repo, goal, {
      fake: new FakeHarness({ id: "fake" }),
    });
    const hold = semaphoresFor(runtime.configs).tryAcquire(["overall"]);
    expect(hold).toBeDefined();
    const red: CheckResult = {
      name: "tests",
      ok: false,
      summary: "timeout",
      output: "",
      fingerprint: "timeout",
    };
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
      expect(semaphoresFor(runtime.configs).held("overall")).toBe(1);
      expect(
        semaphoresFor(runtime.configs).tryAcquire(["overall"]),
      ).toBeUndefined();
    } finally {
      hold?.();
      cleanupFlowRepo(repo);
    }
  });

  it("rejects an invalid retune set without changing the pool", async () => {
    const semaphores = new Semaphores([{ name: "a", max: 2 }]);
    expect(() => semaphores.retune([{ name: "a", max: 0 }])).toThrow();
    expect(semaphores.limit("a")).toBe(2);
    const release = await semaphores.acquire(["a"]);
    release();
  });
});

describe("bounded semaphore waits", () => {
  it("times out a queued acquire naming held/max per waited name", async () => {
    const semaphores = new Semaphores([{ name: "tests-gate", max: 1 }]);
    const held = await semaphores.acquire(["tests-gate"]);
    const err = await semaphores
      .acquire(["tests-gate"], undefined, 30)
      .catch((caught: unknown) => caught);
    expect(err).toBeInstanceOf(AcquireTimeoutError);
    expect((err as AcquireTimeoutError).snapshot).toEqual([
      { name: "tests-gate", held: 1, max: 1 },
    ]);
    expect((err as Error).message).toContain("tests-gate: 1/1");
    // The timed-out waiter is gone: releasing the holder admits the next.
    held();
    const next = await semaphores.acquire(["tests-gate"], undefined, 30);
    next();
  });

  it("grants before the bound and never rejects after", async () => {
    const semaphores = new Semaphores([{ name: "a", max: 1 }]);
    const held = await semaphores.acquire(["a"]);
    const waiting = semaphores.acquire(["a"], undefined, 60);
    held();
    const release = await waiting;
    release();
  });

  it("bounds a declared gate's semaphore wait instead of holding the seat", async () => {
    const semaphores = new Semaphores([{ name: "tests-gate", max: 1 }]);
    const held = await semaphores.acquire(["tests-gate"]);
    const gate = {
      id: "tests",
      command: "true",
      semaphores: ["tests-gate"],
    } as unknown as GateConfig;
    const err = await runDeclaredGate(
      makeTmp("gate-wait-"),
      gate,
      semaphores,
      undefined,
      undefined,
      undefined,
      30,
    ).catch((caught: unknown) => caught);
    expect(err).toBeInstanceOf(AcquireTimeoutError);
    expect((err as Error).message).toContain("tests-gate: 1/1");
    held();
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
