/**
 * A throwaway flow repo wired to one fake harness and runtime, with cleanup
 * after the body. `before` runs after the repo exists but before the runtime,
 * for handlers that must beat the kernel role fallbacks. Tests needing another
 * harness map or an earlier repo edit build their own fixture.
 */

import { FakeHarness } from "../../src/harness/fake/index.js";
import type { KernelRuntime } from "../../src/kernel/types.js";
import {
  type FlowRepo,
  type FlowRepoOptions,
  cleanupFlowRepo,
  makeRuntime,
  setupFlowRepo,
} from "./s2-helpers.js";

export async function withFlow(
  opts: FlowRepoOptions,
  body: (
    flow: FlowRepo & { harness: FakeHarness; runtime: KernelRuntime },
  ) => Promise<void>,
  before?: (harness: FakeHarness, goalDir: string) => void,
): Promise<void> {
  const flowRepo = setupFlowRepo(opts);
  try {
    const harness = new FakeHarness({ id: "fake" });
    before?.(harness, flowRepo.goalDir);
    const runtime = await makeRuntime(flowRepo.repo, flowRepo.goal, {
      fake: harness,
    });
    await body({ ...flowRepo, harness, runtime });
  } finally {
    cleanupFlowRepo(flowRepo.repo);
  }
}
