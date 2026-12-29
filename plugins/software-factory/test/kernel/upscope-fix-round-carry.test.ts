/**
 * A fix round after an earlier upscope raise carries that raise: the prompt
 * names the latest open raise's round and summary and keeps `ending.upscope`
 * for the part still outside the seam, so answering the findings does not drop
 * the remainder the landing round files.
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

async function build(
  records: StepRecord[],
  round: number,
  revision = 0,
): Promise<{ vars: Record<string, string>; prompt: string }> {
  const { repo, goal } = setupFlowRepo();
  try {
    const runtime = await makeRuntime(repo, goal, {
      fake: new FakeHarness({ id: "fake" }),
    });
    const flow = runtime.configs.process.flows["implement-review"]!;
    const file = task("solo", { scope: ["solo.txt"], revision });
    const vars = promptVars(
      runtime,
      file,
      "/wt/solo",
      records,
      round,
      flow,
      undefined,
      "implement",
    );
    return {
      vars,
      prompt: runtime.prompts.render("implementer", {
        ...vars,
        outcome_path: "/wt/solo/outcome.yaml",
      }),
    };
  } finally {
    cleanupFlowRepo(repo);
  }
}

describe("fix-round upscope carry", () => {
  it("gives the fix round the earlier raise and the upscope rule", async () => {
    const { vars, prompt } = await build(
      [implement(1, 1, RAISE, RAISE), reviewChanges(2, 1)],
      2,
    );
    expect(vars.upscope_raise).toBe(`round 1: ${RAISE}`);
    expect(prompt).toContain(`- open upscope raise: round 1: ${RAISE}`);
    expect(prompt).toContain(
      "keep `ending.upscope` set for the part still outside the seam",
    );
  });

  it("gives the round after a re-raise the latest raise", async () => {
    const { vars, prompt } = await build(
      [
        implement(1, 1, RAISE, RAISE),
        reviewChanges(2, 1),
        implement(3, 2, RE_RAISE, RE_RAISE),
        reviewChanges(4, 2),
      ],
      3,
    );
    expect(vars.upscope_raise).toBe(`round 2: ${RE_RAISE}`);
    expect(prompt).not.toContain(RAISE);
  });

  it("gives a slug that never raised none", async () => {
    const { vars, prompt } = await build(
      [
        implement(1, 1, undefined, "delivered in the seam"),
        reviewChanges(2, 1),
      ],
      2,
    );
    expect(vars.upscope_raise).toBe("");
    expect(prompt).not.toContain("open upscope raise");
  });

  it("gives no raise once a later round completed it", async () => {
    const { vars, prompt } = await build(
      [
        implement(1, 1, RAISE, RAISE),
        reviewChanges(2, 1),
        implement(3, 2, undefined, "second seam delivered"),
        reviewChanges(4, 2),
      ],
      3,
    );
    expect(vars.upscope_raise).toBe("");
    expect(prompt).not.toContain("open upscope raise");
  });

  it("gives the raise past a resolve turn that answered no finding", async () => {
    const resolved = rec(3, {
      slug: "solo",
      step: "resolve",
      round: 2,
      outcome: outcome({ summary: "synced the goal head" }),
    });
    const { vars } = await build(
      [implement(1, 1, RAISE, RAISE), reviewChanges(2, 1), resolved],
      3,
    );
    expect(vars.upscope_raise).toBe(`round 1: ${RAISE}`);
  });

  it("gives no raise from a brief the revised task replaced", async () => {
    const parked = rec(2, {
      slug: "solo",
      step: "park",
      round: 1,
      revision: 0,
      actor: "script",
    });
    const { vars } = await build(
      [implement(1, 1, RAISE, RAISE, 0), parked],
      2,
      1,
    );
    expect(vars.upscope_raise).toBe("");
  });

  it("keeps the raise when another task parked at an older revision", async () => {
    const otherPark = rec(3, {
      slug: "other",
      step: "park",
      round: 1,
      revision: 0,
      actor: "script",
    });
    const { vars } = await build(
      [implement(1, 1, RAISE, RAISE, 1), otherPark],
      2,
      1,
    );
    expect(vars.upscope_raise).toBe(`round 1: ${RAISE}`);
  });
});
