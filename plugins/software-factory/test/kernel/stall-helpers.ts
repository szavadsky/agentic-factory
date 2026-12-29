/** Scripted stall turns shared by the scenario tests. */

import {
  fakeTurnIdentity,
  fakeTurnResult,
  type FakeHarness,
} from "../../src/harness/fake/index.js";
import { unmarkedConcerns, unmarkedDebts } from "../../src/kernel/pm.js";
import type { KernelRuntime } from "../../src/kernel/types.js";
import { writeHold } from "./steer-helpers.js";
import { outcome } from "./test-env.js";

/** Forwards every open concern and debt; a parked ending raises one to judge. */
export async function holdOpenConcerns(runtime: KernelRuntime): Promise<void> {
  for (const concern of await unmarkedConcerns(runtime))
    writeHold(runtime, concern.id, []);
  for (const debt of await unmarkedDebts(runtime))
    if (debt.id) writeHold(runtime, debt.id, []);
}

/**
 * A stall turn that leaves its parks for the architect. With a runtime it also
 * forwards every concern and debt the turn lists, so the turn's disposition
 * check accepts the leave; tests that judge them use their own handler.
 */
export function scriptStallLeave(
  harness: FakeHarness,
  slugs: string[],
  reason = "left for the architect",
  runtime?: KernelRuntime | (() => KernelRuntime | undefined),
): void {
  harness.script(
    async (req, ctx) => {
      const store = typeof runtime === "function" ? runtime() : runtime;
      if (store) await holdOpenConcerns(store);
      ctx.writeOutcome(
        outcome({
          summary: `stall leaves ${slugs.join(", ")} parked`,
          stallRoutes: slugs.map((slug) => ({ slug, action: "leave", reason })),
        }),
      );
      return fakeTurnResult(req);
    },
    { when: (req) => fakeTurnIdentity(req).step === "pm" },
  );
}

/**
 * A stall turn that judges nothing: it writes no stallRoutes and leaves
 * concerns and debts unmarked for the boundary to reject.
 */
export function scriptStallJudgedNothing(harness: FakeHarness): void {
  harness.script(
    async (req, ctx) => {
      ctx.writeOutcome(outcome({ summary: "judged nothing" }));
      return fakeTurnResult(req);
    },
    { when: (req) => fakeTurnIdentity(req).step === "pm" },
  );
}
