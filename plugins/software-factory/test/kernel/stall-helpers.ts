/** Scripted stall turns shared by the scenario tests. */

import {
  fakeTurnIdentity,
  fakeTurnResult,
  type FakeHarness,
  type FakeTurnHandler,
} from "../../src/harness/fake/index.js";
import type { TurnRequest } from "../../src/harness/types.js";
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
 * A mid-iteration concern turn lists no stall. One can start between a parked
 * ending's concern and its park record, ahead of the stall turn.
 */
function isConcernTurn(req: TurnRequest): boolean {
  const none = (input: string) =>
    req.prompt.includes(`\n- \`${input}\` = none\n`);
  // Concerns listed, but no stall and no plan-check follow-up to answer.
  return none("SL") && none("PC") && !none("CS");
}

type RuntimeSource =
  KernelRuntime | (() => KernelRuntime | undefined | Promise<KernelRuntime>);

/**
 * Scripts `handler` as the stall turn. With a runtime it first forwards every
 * concern and debt the turn lists (and serves concern turns that run ahead of
 * it), so the turn's disposition check accepts the answer; tests that judge
 * them use their own handler.
 */
export function scriptStallTurn(
  harness: FakeHarness,
  runtime: RuntimeSource | undefined,
  handler: FakeTurnHandler,
): void {
  const forward = async () => {
    const store = typeof runtime === "function" ? await runtime() : runtime;
    if (store) await holdOpenConcerns(store);
  };
  const isPm = (req: TurnRequest) => fakeTurnIdentity(req).step === "pm";
  if (runtime)
    harness.script(
      async (req, ctx) => {
        await forward();
        ctx.writeOutcome(outcome({ summary: "concerns forwarded" }));
        return fakeTurnResult(req);
      },
      { when: (req) => isPm(req) && isConcernTurn(req), fallback: true },
    );
  harness.script(
    async (req, ctx) => {
      await forward();
      return handler(req, ctx);
    },
    { when: (req) => isPm(req) && !(runtime && isConcernTurn(req)) },
  );
}

/** A stall turn that leaves its parks for the architect. */
export function scriptStallLeave(
  harness: FakeHarness,
  slugs: string[],
  reason = "left for the architect",
  runtime?: RuntimeSource,
): void {
  scriptStallTurn(harness, runtime, (req, ctx) => {
    ctx.writeOutcome(
      outcome({
        summary: `stall leaves ${slugs.join(", ")} parked`,
        stallRoutes: slugs.map((slug) => ({ slug, action: "leave", reason })),
      }),
    );
    return fakeTurnResult(req);
  });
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
