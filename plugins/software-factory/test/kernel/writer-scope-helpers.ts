import { expect } from "bun:test";
import { openCicdRepair } from "../../src/kernel/cicd-repair.js";
import type { KernelRuntime } from "../../src/kernel/types.js";

export const REPAIR = "cicd-repair-1";

/** The kernel writer's concurrent creation: a repair task a turn never owns. */
export async function createConcurrentRepair(
  runtime: KernelRuntime,
): Promise<string> {
  const slug = await openCicdRepair(runtime, {
    concernSeq: 4159,
    kind: "failing",
    cause: "flaky identity",
  });
  expect(slug).toBe(REPAIR);
  return (await runtime.store.tasks.texts()).get(slug) ?? "";
}
