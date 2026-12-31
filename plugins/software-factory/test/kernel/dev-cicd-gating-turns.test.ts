import { describe, expect, it } from "bun:test";
import { CICD_REPAIR_TYPE } from "../../src/kernel/cicd-repair-types.js";
import { derive } from "../../src/kernel/derive.js";
import { next } from "../../src/kernel/next.js";
import type { StepRecord } from "../../src/kernel/types.js";
import { makeFlow, makeLimits } from "./dev-cicd-concern-helpers.js";
import { rec, script, task } from "./helpers.js";
import { outcome } from "./test-env.js";

describe("dev CI/CD concern author-turn gating", () => {
  it("a gating CI/CD problem holds only new author turns: QA, review, checks, merge, repair and spikes go", () => {
    const flow = "implement-qa-review";
    const flows = {
      "implement-review": makeFlow(),
      [flow]: {
        steps: [
          { id: "implement", prompt: "implementer", alias: "implementer" },
          {
            id: "qa",
            prompt: "qa",
            alias: "qa",
            qa: true,
            deliverable: "verdict",
          },
          {
            id: "review",
            prompt: "reviewer",
            alias: "reviewer",
            review: true,
            deliverable: "verdict",
          },
        ],
      },
      spike: makeFlow(),
    };
    const implement = (seq: number, slug: string): StepRecord =>
      rec(seq, {
        slug,
        step: "implement",
        outcome: outcome({
          ending: { ending: "integrate" },
          summary: `${slug} implemented`,
        }),
      });
    const checks = (seq: number, slug: string): StepRecord =>
      script(seq, { slug, step: "checks", ok: true });
    const qaAccept = (seq: number, slug: string): StepRecord =>
      rec(seq, {
        slug,
        step: "qa",
        outcome: outcome({
          ending: { ending: "integrate" },
          summary: `${slug} qa`,
          qa: { verdict: "accept" },
        }),
      });
    const records: StepRecord[] = [
      rec(1, {
        slug: "raiser",
        step: "implement",
        outcome: outcome({
          ending: { ending: "integrate" },
          summary: "raised",
          cicdConcern: { kind: "failing", summary: "goal suite is red" },
        }),
      }),
      implement(2, "qa-task"),
      checks(3, "qa-task"),
      implement(4, "review-task"),
      checks(5, "review-task"),
      qaAccept(6, "review-task"),
      checks(7, "review-task"),
      implement(8, "approved"),
      checks(9, "approved"),
      qaAccept(10, "approved"),
      rec(11, {
        slug: "approved",
        step: "review",
        outcome: outcome({
          ending: { ending: "integrate" },
          summary: "approved",
          verdict: "approve",
        }),
      }),
      implement(12, "reopened"),
      checks(13, "reopened"),
      qaAccept(14, "reopened"),
      checks(15, "reopened"),
      rec(16, {
        slug: "reopened",
        step: "review",
        outcome: outcome({
          ending: { ending: "integrate" },
          summary: "changes",
          verdict: "changes",
        }),
      }),
    ];
    const tasks = [
      task("raiser", { flow }),
      task("qa-task", { flow }),
      task("review-task", { flow }),
      task("approved", { flow }),
      task("reopened", { flow }),
      task("fresh", { flow }),
      task("repair", { flow, type: CICD_REPAIR_TYPE }),
      task("spk", { flow: "spike", kind: "spike" }),
    ];
    const state = derive(tasks, records, flows);
    expect(state.tasks["qa-task"]?.phase).toBe("qa");
    expect(state.tasks["review-task"]?.phase).toBe("review");
    expect(state.tasks["approved"]?.phase).toBe("merge");
    expect(state.tasks["reopened"]?.phase).toBe("implement");
    expect(state.tasks["reopened"]?.started).toBe(true);

    const actions = next(state, makeLimits(flows), new Set());
    expect(actions[0]).toEqual({
      kind: "dev-pipeline",
      slug: "raiser",
      concernSeq: 1,
    });
    expect(actions).toContainEqual({ kind: "checks", slug: "raiser" });
    expect(actions).toContainEqual({
      kind: "step",
      slug: "qa-task",
      step: "qa",
      round: 1,
    });
    expect(actions).toContainEqual({
      kind: "step",
      slug: "review-task",
      step: "review",
      round: 1,
    });
    expect(actions).toContainEqual({ kind: "merge", slug: "approved" });
    expect(actions).toContainEqual({
      kind: "step",
      slug: "repair",
      step: "implement",
      round: 1,
    });
    expect(actions).toContainEqual({
      kind: "step",
      slug: "spk",
      step: "implement",
      round: 1,
    });
    expect(
      actions
        .flatMap((action) =>
          action.kind === "step" && action.step === "implement"
            ? [action.slug]
            : [],
        )
        .sort(),
    ).toEqual(["repair", "spk"]);
    const slugs = actions.flatMap((action) =>
      "slug" in action ? [action.slug] : [],
    );
    expect(slugs).not.toContain("reopened");
    expect(slugs).not.toContain("fresh");
  });
});
