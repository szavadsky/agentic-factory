/**
 * A second upscope in one chain joins the checker brief without PM judging,
 * preserving a task follow-up or a PM block hold.
 */

import { describe, expect, it } from "bun:test";
import { recordedConcernId } from "../../src/core/concerns.js";
import { deriveConcerns } from "../../src/kernel/concern-dispositions.js";
import { PLAN_CHECK_STEP } from "../../src/kernel/plan-check.js";
import { briefConcernIds } from "../../src/kernel/plan-check-concerns.js";
import { concernsToJudge } from "../../src/kernel/pm/holds.js";
import { script, task } from "./helpers.js";

describe("second upscope in one chain", () => {
  const raiseA = script(1, {
    slug: "a",
    step: "upscope-concern",
    ok: true,
    outcome: {
      status: "done",
      summary: "remainder a",
      concerns: [
        {
          kind: "upscope",
          calibration: "architect",
          text: "upscope remainder for a: second seam",
          evidence: "seam a; branch b; head h",
        },
      ],
      forward: [],
    },
  });
  const raiseB = script(2, {
    slug: "b",
    step: "upscope-concern",
    ok: true,
    outcome: {
      status: "done",
      summary: "remainder b",
      concerns: [
        {
          kind: "upscope",
          calibration: "architect",
          text: "upscope remainder for b: third seam",
          evidence: "seam b; branch b2; head h2",
        },
      ],
      forward: [],
    },
  });
  const idA = recordedConcernId({
    kind: "upscope",
    text: "upscope remainder for a: second seam",
  });
  const idB = recordedConcernId({
    kind: "upscope",
    text: "upscope remainder for b: third seam",
  });

  const asIds = (values: Iterable<string | { id: string }>): string[] =>
    [...values].map((value) => (typeof value === "string" ? value : value.id));

  it("sends a base: continuation's upscope to the plan checker", () => {
    const records = [raiseA, raiseB];
    const tasks = [task("a"), task("b", { base: "a" })];
    const { dispositions } = deriveConcerns(records, { tasks });
    expect(dispositions.get(idB)?.kind).toBe("plan-checker");
    expect(dispositions.get(idA)?.kind).not.toBe("plan-checker");
    // The chained raise is briefed to the checker but gets no automatic PM
    // judging; the first raise in the chain stays PM-judged.
    expect(asIds(briefConcernIds(records, tasks))).toContain(idB);
    expect(asIds(concernsToJudge(records, new Set(), tasks))).toContain(idA);
    expect(asIds(concernsToJudge(records, new Set(), tasks))).not.toContain(
      idB,
    );
  });

  it("sends a citing follow-up's upscope to the plan checker", () => {
    const records = [raiseA, raiseB];
    const tasks = [task("a"), task("b", { concerns: [idA] })];
    const { dispositions } = deriveConcerns(records, { tasks });
    expect(dispositions.get(idB)?.kind).toBe("plan-checker");
    expect(asIds(briefConcernIds(records, tasks))).toContain(idB);
    expect(asIds(concernsToJudge(records, new Set(), tasks))).not.toContain(
      idB,
    );
  });

  it("preserves a checker task entry's follow-up disposition", () => {
    const checker = script(3, {
      slug: undefined,
      step: PLAN_CHECK_STEP,
      ok: true,
      outcome: {
        status: "done",
        summary: "plan checked",
        concerns: [],
        forward: [],
        planCheck: {
          verdict: "progress",
          evidence: [],
          followUps: [
            {
              kind: "new",
              slug: "fix-b",
              milestone: "m",
              concerns: [idB],
              reason: "do it",
            },
          ],
          concerns: [
            { id: idB, action: "task", slug: "fix-b", reason: "do it" },
          ],
        },
      },
    });
    const { dispositions } = deriveConcerns([raiseA, raiseB, checker], {
      tasks: [task("a"), task("b", { base: "a" }), task("fix-b")],
    });
    expect(dispositions.get(idB)).toMatchObject({
      kind: "follow-up",
      slug: "fix-b",
    });
    expect(dispositions.get(idB)?.kind).not.toBe("plan-checker");
  });

  it("preserves a bare PM block hold's architect disposition", () => {
    const records = [raiseA, raiseB];
    const tasks = [
      task("a"),
      task("b", { base: "a" }),
      task("dependent", { deps: ["b"] }),
    ];
    const { dispositions } = deriveConcerns(records, {
      tasks,
      holds: [{ steer: idB }],
    });
    // The send-on must not overwrite the hold to plan-checker: the dependent
    // task stays held pending the architect.
    expect(dispositions.get(idB)?.kind).toBe("architect");
  });

  it("dismisses a chained upscope under a closed PM hold", () => {
    const records = [raiseA, raiseB];
    const tasks = [
      task("a"),
      task("b", { base: "a" }),
      task("dependent", { deps: ["b"] }),
    ];
    const { dispositions } = deriveConcerns(records, {
      tasks,
      holds: [{ steer: idB, closed: "not needed" }],
    });
    expect(dispositions.get(idB)?.kind).toBe("dismissed");
    expect(dispositions.get(idB)?.kind).not.toBe("plan-checker");
  });
});
