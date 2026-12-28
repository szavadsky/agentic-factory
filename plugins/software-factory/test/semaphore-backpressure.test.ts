import { describe, expect, it } from "bun:test";
import {
  findBackpressureCycle,
  findTurnToGateBackpressurePath,
} from "../src/core/semaphore-backpressure.js";
import {
  AcquireAborted,
  AcquireTimeoutError,
  Semaphores,
} from "../src/core/semaphores.js";

describe("semaphore backpressure", () => {
  it("applies hysteresis: engages at triggerAt, holds in deadband, releases at releaseAt", async () => {
    const semaphores = new Semaphores([
      {
        name: "gates",
        max: 1,
        backpressure: [
          { target: "tasks", triggerAt: 3, releaseAt: 1, limit: 1 },
        ],
      },
      { name: "tasks", max: 4 },
    ]);
    let releases = 0;
    const unsubscribe = semaphores.onBackpressureRelease(() => {
      releases += 1;
    });

    const gateHold = await semaphores.acquire(["gates"]);
    const w1 = semaphores.acquire(["gates"]);
    const w2 = semaphores.acquire(["gates"]);
    expect(semaphores.queued("gates")).toBe(2);
    expect(semaphores.effectiveLimit("tasks")).toBe(4);

    // 3rd waiter hits triggerAt -> engages pressure.
    const w3 = semaphores.acquire(["gates"]);
    expect(semaphores.queued("gates")).toBe(3);
    expect(semaphores.effectiveLimit("tasks")).toBe(1);
    expect(releases).toBe(0);

    // Dropping to 2 stays above releaseAt (1): pressure stays on (no flicker).
    gateHold();
    const r1 = await w1;
    expect(semaphores.queued("gates")).toBe(2);
    expect(semaphores.effectiveLimit("tasks")).toBe(1);
    expect(releases).toBe(0);

    // Dropping to 1 hits releaseAt (1): pressure clears.
    r1();
    const r2 = await w2;
    expect(semaphores.queued("gates")).toBe(1);
    expect(semaphores.effectiveLimit("tasks")).toBe(4);
    expect(releases).toBe(1);

    // Re-growing to 2 stays below triggerAt (3): does not flicker back on.
    const w4 = semaphores.acquire(["gates"]);
    expect(semaphores.queued("gates")).toBe(2);
    expect(semaphores.effectiveLimit("tasks")).toBe(4);

    // Draining completely keeps it off and emits no extra release.
    unsubscribe();
    r2();
    const r3 = await w3;
    r3();
    const r4 = await w4;
    r4();
    expect(semaphores.held("gates")).toBe(0);
    expect(releases).toBe(1);
  });

  it("slows new starts without stopping running holders and always allows one start", async () => {
    const semaphores = new Semaphores([
      {
        name: "gates",
        max: 1,
        backpressure: [{ target: "tasks", triggerAt: 1, releaseAt: 0 }],
      },
      { name: "tasks", max: 4 },
    ]);

    // Start two running task holders before pressure begins.
    const running1 = await semaphores.acquire(["tasks"]);
    const running2 = await semaphores.acquire(["tasks"]);
    expect(semaphores.held("tasks")).toBe(2);

    // Queue one gate -> pressure engages with default limit 1.
    const gateHold = await semaphores.acquire(["gates"]);
    const queuedGate = semaphores.acquire(["gates"]);
    expect(semaphores.effectiveLimit("tasks")).toBe(1);

    // Both running holders remain held; a third start is blocked.
    expect(semaphores.held("tasks")).toBe(2);
    expect(semaphores.tryAcquire(["tasks"])).toBeUndefined();

    // One finishes (1 still held): still blocked at effective limit 1.
    running1();
    expect(semaphores.held("tasks")).toBe(1);
    expect(semaphores.tryAcquire(["tasks"])).toBeUndefined();

    // Both finish (0 held): one start stays possible even under active pressure.
    running2();
    const solo = semaphores.tryAcquire(["tasks"]);
    expect(solo).toBeDefined();
    expect(semaphores.held("tasks")).toBe(1);
    expect(semaphores.tryAcquire(["tasks"])).toBeUndefined();

    solo?.();
    gateHold();
    (await queuedGate)();
    expect(semaphores.effectiveLimit("tasks")).toBe(4);
  });

  it("takes the lowest active limit across multiple sources, floored at 1", async () => {
    const semaphores = new Semaphores([
      {
        name: "lint-gate",
        max: 1,
        backpressure: [
          { target: "tasks", triggerAt: 1, releaseAt: 0, limit: 3 },
        ],
      },
      {
        name: "test-gate",
        max: 1,
        backpressure: [
          { target: "tasks", triggerAt: 1, releaseAt: 0, limit: 1 },
        ],
      },
      { name: "tasks", max: 5 },
    ]);

    const lintHold = await semaphores.acquire(["lint-gate"]);
    const testHold = await semaphores.acquire(["test-gate"]);
    const lintWait = semaphores.acquire(["lint-gate"]);
    expect(semaphores.effectiveLimit("tasks")).toBe(3);

    const testWait = semaphores.acquire(["test-gate"]);
    expect(semaphores.effectiveLimit("tasks")).toBe(1);

    // Clearing only the tighter rule relaxes back to the remaining active rule (3).
    testHold();
    const testNext = await testWait;
    expect(semaphores.effectiveLimit("tasks")).toBe(3);

    lintHold();
    (await lintWait)();
    testNext();
    expect(semaphores.effectiveLimit("tasks")).toBe(5);
  });

  it("wakes blocked target waiters when queued source waiters abort or time out", async () => {
    const semaphores = new Semaphores([
      {
        name: "gates",
        max: 1,
        backpressure: [
          { target: "tasks", triggerAt: 1, releaseAt: 0, limit: 1 },
        ],
      },
      { name: "tasks", max: 2 },
    ]);
    let releases = 0;
    semaphores.onBackpressureRelease(() => {
      releases += 1;
    });

    const gateHold = await semaphores.acquire(["gates"]);
    const taskHold = await semaphores.acquire(["tasks"]);
    const abort = new AbortController();
    const abortedGate = semaphores.acquire(["gates"], abort.signal);
    expect(semaphores.effectiveLimit("tasks")).toBe(1);

    let grantedAfterAbort = false;
    const waitingTask = semaphores.acquire(["tasks"]).then((release) => {
      grantedAfterAbort = true;
      return release;
    });
    expect(semaphores.queued("tasks")).toBe(1);
    expect(grantedAfterAbort).toBe(false);

    // Aborting the queued gate clears pressure and grants the waiting task immediately.
    abort.abort();
    await expect(abortedGate).rejects.toBeInstanceOf(AcquireAborted);
    const task2 = await waitingTask;
    expect(grantedAfterAbort).toBe(true);
    expect(releases).toBe(1);
    expect(semaphores.held("tasks")).toBe(2);
    task2();

    // Timeout on a queued gate also clears pressure and wakes the target waiter.
    const timedOutGate = semaphores.acquire(["gates"], undefined, 25);
    expect(semaphores.effectiveLimit("tasks")).toBe(1);
    const waitingTask2 = semaphores.acquire(["tasks"]);
    await expect(timedOutGate).rejects.toBeInstanceOf(AcquireTimeoutError);
    const task3 = await waitingTask2;
    expect(releases).toBe(2);
    task3();
    taskHold();
    gateHold();
  });

  it("preserves hysteresis on retune, wakes waiters when a rule is dropped, and rejects invalid sets atomically", async () => {
    const semaphores = new Semaphores([
      {
        name: "gates",
        max: 1,
        backpressure: [
          { target: "tasks", triggerAt: 2, releaseAt: 0, limit: 1 },
        ],
      },
      { name: "tasks", max: 3 },
    ]);
    let releases = 0;
    semaphores.onBackpressureRelease(() => {
      releases += 1;
    });

    const gateHold = await semaphores.acquire(["gates"]);
    const w1 = semaphores.acquire(["gates"]);
    const w2 = semaphores.acquire(["gates"]);
    expect(semaphores.effectiveLimit("tasks")).toBe(1);
    gateHold();
    const g1 = await w1;
    // Now queued = 1 (inside deadband).
    expect(semaphores.effectiveLimit("tasks")).toBe(1);

    // Retune keeping the same rule keeps it latched active.
    semaphores.retune([
      {
        name: "gates",
        max: 1,
        backpressure: [
          { target: "tasks", triggerAt: 2, releaseAt: 0, limit: 1 },
        ],
      },
      { name: "tasks", max: 3 },
    ]);
    expect(semaphores.effectiveLimit("tasks")).toBe(1);

    // Invalid retune (cycle / bad thresholds / undeclared target) leaves pool untouched.
    expect(() =>
      semaphores.retune([
        {
          name: "gates",
          max: 1,
          backpressure: [{ target: "tasks", triggerAt: 1, releaseAt: 0 }],
        },
        {
          name: "tasks",
          max: 3,
          backpressure: [{ target: "gates", triggerAt: 1, releaseAt: 0 }],
        },
      ]),
    ).toThrow(/cycle/);
    expect(() =>
      semaphores.retune([
        {
          name: "gates",
          max: 1,
          backpressure: [{ target: "tasks", triggerAt: 1, releaseAt: 1 }],
        },
        { name: "tasks", max: 3 },
      ]),
    ).toThrow(/strictly lower/);
    expect(() =>
      semaphores.retune([
        {
          name: "gates",
          max: 1,
          backpressure: [{ target: "missing", triggerAt: 1, releaseAt: 0 }],
        },
        { name: "tasks", max: 3 },
      ]),
    ).toThrow(/not declared/);
    expect(semaphores.effectiveLimit("tasks")).toBe(1);

    // Dropping the active rule wakes blocked waiters and notifies release listeners.
    const t1 = await semaphores.acquire(["tasks"]);
    let t2Granted = false;
    const t2Promise = semaphores.acquire(["tasks"]).then((release) => {
      t2Granted = true;
      return release;
    });
    expect(semaphores.queued("tasks")).toBe(1);
    expect(t2Granted).toBe(false);

    semaphores.retune([
      { name: "gates", max: 1 },
      { name: "tasks", max: 3 },
    ]);
    const t2 = await t2Promise;
    expect(t2Granted).toBe(true);
    expect(releases).toBe(1);
    expect(semaphores.effectiveLimit("tasks")).toBe(3);

    t1();
    t2();
    g1();
    (await w2)();
  });
});

describe("semaphore backpressure retune and graph validation", () => {
  it("retune drops an active rule and engages a new rule on an already-queued source", async () => {
    const semaphores = new Semaphores([
      {
        name: "gates",
        max: 1,
        backpressure: [
          { target: "tasks", triggerAt: 1, releaseAt: 0, limit: 1 },
        ],
      },
      { name: "lint-gate", max: 1 },
      { name: "tasks", max: 4 },
      { name: "builds", max: 4 },
    ]);

    const gateHold = await semaphores.acquire(["gates"]);
    const lintHold = await semaphores.acquire(["lint-gate"]);
    const gateWait = semaphores.acquire(["gates"]);
    const lintWait = semaphores.acquire(["lint-gate"]);
    expect(semaphores.queued("gates")).toBe(1);
    expect(semaphores.queued("lint-gate")).toBe(1);
    expect(semaphores.effectiveLimit("tasks")).toBe(1);
    expect(semaphores.effectiveLimit("builds")).toBe(4);

    const tasksHold = await semaphores.acquire(["tasks"]);
    let tasksGranted = false;
    const tasksWait = semaphores.acquire(["tasks"]).then((release) => {
      tasksGranted = true;
      return release;
    });
    const buildsHold1 = await semaphores.acquire(["builds"]);
    const buildsHold2 = await semaphores.acquire(["builds"]);
    expect(semaphores.queued("tasks")).toBe(1);
    expect(tasksGranted).toBe(false);

    // Both sources already have queued waiters when the rule set is swapped.
    semaphores.retune([
      { name: "gates", max: 1 },
      {
        name: "lint-gate",
        max: 1,
        backpressure: [
          { target: "builds", triggerAt: 1, releaseAt: 0, limit: 2 },
        ],
      },
      { name: "tasks", max: 4 },
      { name: "builds", max: 4 },
    ]);
    // The old rule's target relaxes immediately; the new rule engages from
    // lint-gate's pre-existing queue without needing another enqueue.
    expect(semaphores.effectiveLimit("tasks")).toBe(4);
    expect(semaphores.effectiveLimit("builds")).toBe(2);

    const tasksNext = await tasksWait;
    expect(tasksGranted).toBe(true);
    expect(semaphores.tryAcquire(["builds"])).toBeUndefined();

    tasksHold();
    tasksNext();
    buildsHold1();
    buildsHold2();
    gateHold();
    (await gateWait)();
    lintHold();
    (await lintWait)();
    expect(semaphores.effectiveLimit("builds")).toBe(4);
  });

  it("detects multi-node cycles and turn-to-gate inversion paths", () => {
    expect(
      findBackpressureCycle([
        {
          name: "a",
          max: 1,
          backpressure: [{ target: "b", triggerAt: 1, releaseAt: 0 }],
        },
        {
          name: "b",
          max: 1,
          backpressure: [{ target: "c", triggerAt: 1, releaseAt: 0 }],
        },
        {
          name: "c",
          max: 1,
          backpressure: [{ target: "a", triggerAt: 1, releaseAt: 0 }],
        },
      ]),
    ).toEqual(["a", "b", "c", "a"]);

    const inverted = [
      {
        name: "overall",
        max: 2,
        backpressure: [{ target: "mid", triggerAt: 1, releaseAt: 0 }],
      },
      {
        name: "mid",
        max: 2,
        backpressure: [{ target: "tests-gate", triggerAt: 1, releaseAt: 0 }],
      },
      { name: "tests-gate", max: 1 },
    ];
    expect(
      findTurnToGateBackpressurePath(
        inverted,
        new Set(["overall"]),
        new Set(["tests-gate"]),
      ),
    ).toEqual(["overall", "mid", "tests-gate"]);

    expect(
      findTurnToGateBackpressurePath(
        [
          {
            name: "tests-gate",
            max: 1,
            backpressure: [{ target: "overall", triggerAt: 1, releaseAt: 0 }],
          },
          { name: "overall", max: 3 },
        ],
        new Set(["overall"]),
        new Set(["tests-gate"]),
      ),
    ).toBeUndefined();
  });
});
