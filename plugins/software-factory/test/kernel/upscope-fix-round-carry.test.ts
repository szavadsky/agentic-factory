/**
 * A fix round after an earlier upscope raise is given the latest open raise's
 * round and summary, so answering the findings does not drop the remainder the
 * landing round files.
 */

import { describe, expect, it } from "bun:test";
import { FakeHarness } from "../../src/harness/fake/index.js";
import { promptVars } from "../../src/kernel/flow-context.js";
import type { StepRecord } from "../../src/kernel/types.js";
import { rec, task } from "./helpers.js";
import { cleanupFlowRepo, makeRuntime, setupFlowRepo } from "./s2-helpers.js";
import { outcome } from "./test-env.js";

const RAISE = "the sibling repo needs its own seam";
const RE_RAISE = "the sibling repo seam stays open";

function implement(
  seq: number,
  round: number,
  upscope: string | undefined,
  summary: string,
  revision = 0,
): StepRecord {
  return rec(seq, {
    slug: "solo",
    step: "implement",
    round,
    revision,
    outcome: outcome({
      ending: { ending: "integrate", ...(upscope ? { upscope } : {}) },
      summary,
    }),
  });
}

function reviewChanges(seq: number, round: number): StepRecord {
  return rec(seq, {
    slug: "solo",
    step: "review",
    round,
    outcome: outcome({
      ending: { ending: "integrate" },
      summary: "1. solo.txt must say v2",
      verdict: "changes",
    }),
  });
}

/** The open raise the implement turn of `round` is given. */
async function openRaise(
  records: StepRecord[],
  round: number,
  revision = 0,
): Promise<string | undefined> {
  const { repo, goal } = setupFlowRepo();
  try {
    const runtime = await makeRuntime(repo, goal, {
      fake: new FakeHarness({ id: "fake" }),
    });
    const vars = promptVars(
      runtime,
      task("solo", { scope: ["solo.txt"], revision }),
      "/wt/solo",
      records,
      round,
      runtime.configs.process.flows["implement-review"]!,
      undefined,
      "implement",
    );
    return vars.upscope_raise;
  } finally {
    cleanupFlowRepo(repo);
  }
}

describe("fix-round upscope carry", () => {
  it("gives the fix round the earlier raise", async () => {
    expect(
      await openRaise([implement(1, 1, RAISE, RAISE), reviewChanges(2, 1)], 2),
    ).toBe(`round 1: ${RAISE}`);
  });

  it("gives the round after a re-raise the latest raise", async () => {
    expect(
      await openRaise(
        [
          implement(1, 1, RAISE, RAISE),
          reviewChanges(2, 1),
          implement(3, 2, RE_RAISE, RE_RAISE),
          reviewChanges(4, 2),
        ],
        3,
      ),
    ).toBe(`round 2: ${RE_RAISE}`);
  });

  it("gives a slug that never raised none", async () => {
    expect(
      await openRaise(
        [
          implement(1, 1, undefined, "delivered in the seam"),
          reviewChanges(2, 1),
        ],
        2,
      ),
    ).toBe("");
  });

  it("gives no raise once a later round completed it", async () => {
    expect(
      await openRaise(
        [
          implement(1, 1, RAISE, RAISE),
          reviewChanges(2, 1),
          implement(3, 2, undefined, "second seam delivered"),
          reviewChanges(4, 2),
        ],
        3,
      ),
    ).toBe("");
  });

  it("gives the raise past a resolve turn that answered no finding", async () => {
    const resolved = rec(3, {
      slug: "solo",
      step: "resolve",
      round: 2,
      outcome: outcome({ summary: "synced the goal head" }),
    });
    expect(
      await openRaise(
        [implement(1, 1, RAISE, RAISE), reviewChanges(2, 1), resolved],
        3,
      ),
    ).toBe(`round 1: ${RAISE}`);
  });

  it("gives no raise from a brief the revised task replaced", async () => {
    const parked = rec(2, {
      slug: "solo",
      step: "park",
      round: 1,
      revision: 0,
      actor: "script",
    });
    expect(
      await openRaise([implement(1, 1, RAISE, RAISE, 0), parked], 2, 1),
    ).toBe("");
  });

  it("keeps the raise when another task parked at an older revision", async () => {
    const otherPark = rec(3, {
      slug: "other",
      step: "park",
      round: 1,
      revision: 0,
      actor: "script",
    });
    expect(
      await openRaise([implement(1, 1, RAISE, RAISE, 1), otherPark], 2, 1),
    ).toBe(`round 1: ${RAISE}`);
  });
});
