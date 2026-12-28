import { describe, expect, it } from "bun:test";
import {
  AcquireAborted,
  AcquireTimeoutError,
  Semaphores,
} from "../../src/core/semaphores.js";

describe("whole-semaphore hold", () => {
  it("is not starved by later single holders", async () => {
    const semaphores = new Semaphores([
      { name: "a", max: 2 },
      { name: "b", max: 1 },
    ]);
    const first = await semaphores.acquire(["a"]);
    const order: string[] = [];
    const whole = semaphores.acquireAll(["a"]).then((release) => {
      order.push("whole");
      return release;
    });
    expect(semaphores.tryAcquire(["a"])).toBeUndefined();
    const later = semaphores.acquire(["a"]).then((release) => {
      order.push("later");
      return release;
    });
    // Names it does not drain stay available.
    semaphores.tryAcquire(["b"])!();
    first();
    const releaseWhole = await whole;
    expect(semaphores.held("a")).toBe(2);
    expect(order).toEqual(["whole"]);
    releaseWhole();
    (await later)();
    expect(semaphores.held("a")).toBe(0);
  });

  it("stops draining once its wait is refused or aborted", async () => {
    const semaphores = new Semaphores([{ name: "a", max: 2 }]);
    const holder = await semaphores.acquire(["a"]);
    const refused = semaphores.acquireAll(["a"], undefined, 20);
    const behindRefused = semaphores.acquire(["a"]);
    await expect(refused).rejects.toBeInstanceOf(AcquireTimeoutError);
    (await behindRefused)();

    const controller = new AbortController();
    const aborted = semaphores.acquireAll(["a"], controller.signal);
    const behindAborted = semaphores.acquire(["a"]);
    controller.abort();
    await expect(aborted).rejects.toBeInstanceOf(AcquireAborted);
    (await behindAborted)();
    holder();
    expect(semaphores.held("a")).toBe(0);
  });
});
