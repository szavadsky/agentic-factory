/**
 * Upscope merges the delivered part with a follow-up: an implementer upscope
 * runs review and merge in one iteration and the kernel records the
 * remainder as a blocking concern; an empty delivery parks and continues
 * from the kept branch; a legacy upscope park still derives; an unconsumed
 * raise reaches a later iteration.
 */

import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import type { FakeHarness } from "../../src/harness/fake/index.js";
import { fakeTurnResult } from "../../src/harness/fake/index.js";
import type { ConsultContext } from "../../src/kernel/boundary-types.js";
import { upscopeEscalation } from "../../src/kernel/context-pack/escalation.js";
import { derive } from "../../src/kernel/derive.js";
import { stepRecordSchema } from "../../src/kernel/record-schema.js";
import { rec, script, task } from "./helpers.js";
import { runDispatchScenario } from "./scenario-helpers.js";
import { whenTurn } from "./s2-helpers.js";
import { outcome } from "./test-env.js";

/** One implementer turn for `slug` writing `file`, ending `status`. */
function scriptImplement(
  harness: FakeHarness,
  slug: string,
  file: string | null,
  status: "done" | "upscope",
  summary: string,
  extra: {
    version?: string;
    replies?: { finding: number; reply: string }[];
  } = {},
): void {
  harness.script(
    (req, ctx) => {
      if (file !== null)
        fs.writeFileSync(
          path.join(req.cwd!, file),
          `${extra.version ?? "v1"}\n`,
          "utf8",
        );
      ctx.writeOutcome({
        ending: {
          ending: "integrate",
          ...(status === "upscope" ? { upscope: summary } : {}),
        },
        summary,
        changeSummary: file ? `add ${file}` : "no delivery",
        concerns: [],
        forward: [],
        ...(extra.replies ? { replies: extra.replies } : {}),
      });
      return fakeTurnResult(req);
    },
    { when: whenTurn({ slug, step: "implement" }) },
  );
}

/** One approving review turn for `slug`. */
function scriptApprove(harness: FakeHarness, slug: string): void {
  harness.script(
    (req, ctx) => {
      ctx.writeOutcome({
        ending: { ending: "integrate" },
        summary: "approved",
        verdict: "approve",
        changeSummary: "add file",
        concerns: [],
        forward: [],
      });
      return fakeTurnResult(req);
    },
    { when: whenTurn({ slug, step: "review" }) },
  );
}

/** One change-requesting review turn for `slug`. */
function scriptReviewChanges(
  harness: FakeHarness,
  slug: string,
  finding: string,
): void {
  harness.script(
    (req, ctx) => {
      ctx.writeOutcome({
        ending: { ending: "integrate" },
        summary: finding,
        verdict: "changes",
        changeSummary: "request the remainder in scope",
        concerns: [],
        forward: [],
      });
      return fakeTurnResult(req);
    },
    { when: whenTurn({ slug, step: "review" }) },
  );
}

/** The PM concern poll's fallback turn: notes the concern, leaves any park. */
function scriptPmNote(harness: FakeHarness, leaveSlug?: string): void {
  harness.script(
    (req, ctx) => {
      ctx.writeOutcome(
        outcome({
          summary: "concern noted",
          ...(leaveSlug
            ? {
                stallRoutes: [
                  {
                    slug: leaveSlug,
                    action: "leave" as const,
                    reason: "the continuation carries the remainder",
                  },
                ],
              }
            : {}),
        }),
      );
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: "pm" }), fallback: true },
  );
}

describe("upscope merge and follow-up", () => {
  it("merges the part and runs the dependent in the same iteration", async () => {
    await runDispatchScenario({
      tasks: [
        task("solo", { scope: ["solo.txt"] } as never),
        task("dependent", { deps: ["solo"], scope: ["dep.txt"] } as never),
      ],
      script: (harness) => {
        scriptImplement(
          harness,
          "solo",
          "solo.txt",
          "upscope",
          "needs a second seam",
        );
        scriptApprove(harness, "solo");
        scriptPmNote(harness);
        scriptImplement(harness, "dependent", "dep.txt", "done", "done");
        scriptApprove(harness, "dependent");
      },
      prime: (_runtime, { goalDir }) => {
        fs.writeFileSync(
          path.join(goalDir, "plan.md"),
          "# Plan\n\nTwo seams.\n",
          "utf8",
        );
      },
      assert: ({ checkout, dispatch, records, state }) => {
        expect(dispatch.reason).toBe("boundary");
        expect(state.tasks.solo!.status).toBe("merged");
        expect(state.tasks.dependent!.status).toBe("merged");
        expect(
          records.filter((r) => r.slug === "solo" && r.step === "park"),
        ).toHaveLength(0);
        expect(fs.existsSync(path.join(checkout, "solo.txt"))).toBe(true);
        expect(fs.existsSync(path.join(checkout, "dep.txt"))).toBe(true);

        // Merge and the remainder concern precede the dependent's first turn:
        // the fast-path decision lands before admission, in this iteration.
        const concern = records.find((r) => r.step === "upscope-concern");
        expect(concern?.outcome?.concerns[0]?.kind).toBe("upscope");
        expect(concern?.outcome?.concerns[0]?.evidence).toMatch(
          /seam solo; branch [^;]+; head [0-9a-f]{40}/,
        );
        const dependentTurn = records.find(
          (r) =>
            r.slug === "dependent" &&
            r.step === "implement" &&
            r.actor === "agent",
        );
        expect(dependentTurn?.iteration).toBe(1);
        expect((concern?.seq ?? Infinity) < (dependentTurn?.seq ?? 0)).toBe(
          true,
        );
        expect(records.some((r) => r.step === "pm")).toBe(true);
      },
    });
  });

  it("files no remainder when a fix round completes it in scope", async () => {
    await runDispatchScenario({
      tasks: [task("solo", { scope: ["solo.txt"] })],
      script: (harness) => {
        scriptImplement(
          harness,
          "solo",
          "solo.txt",
          "upscope",
          "needs a second seam",
        );
        scriptReviewChanges(harness, "solo", "1. solo.txt:1 must say v2");
        scriptImplement(
          harness,
          "solo",
          "solo.txt",
          "done",
          "second seam done",
          {
            version: "v2",
            replies: [{ finding: 1, reply: "second seam done" }],
          },
        );
        scriptApprove(harness, "solo");
        scriptPmNote(harness);
      },
      assert: ({ records, state }) => {
        expect(state.tasks.solo!.status).toBe("merged");
        expect(
          records
            .filter((r) => r.slug === "solo" && r.step === "implement")
            .map((r) => r.round),
        ).toEqual([1, 2]);
        expect(
          records.filter(
            (r) => r.slug === "solo" && r.step === "upscope-concern",
          ),
        ).toHaveLength(0);
      },
    });
  });

  it("files a raise still open at the final round", async () => {
    await runDispatchScenario({
      tasks: [task("solo", { scope: ["solo.txt"] })],
      script: (harness) => {
        scriptImplement(
          harness,
          "solo",
          "solo.txt",
          "upscope",
          "needs a second seam",
        );
        scriptReviewChanges(harness, "solo", "1. solo.txt:1 must say v2");
        scriptImplement(
          harness,
          "solo",
          "solo.txt",
          "upscope",
          "still needs a second seam",
          { version: "v2", replies: [{ finding: 1, reply: "part two only" }] },
        );
        scriptApprove(harness, "solo");
        scriptPmNote(harness);
      },
      assert: ({ records, state }) => {
        expect(state.tasks.solo!.status).toBe("merged");
        const concerns = records.filter(
          (r) => r.slug === "solo" && r.step === "upscope-concern",
        );
        expect(concerns).toHaveLength(1);
        expect(concerns[0]?.outcome?.concerns[0]?.text).toContain(
          "still needs a second seam",
        );
        expect(concerns[0]?.outcome?.concerns[0]?.text).not.toContain(
          "remainder for solo: needs a second seam",
        );
        expect(concerns[0]?.outcome?.concerns[0]?.evidence).toMatch(
          /seam solo; branch [^;]+; head [0-9a-f]{40}/,
        );
      },
    });
  });

  it("finishes an approved empty delivery and records the remainder concern", async () => {
    await runDispatchScenario({
      tasks: [
        task("solo", { scope: ["solo.txt"] } as never),
        task("cont", { base: "solo", scope: ["cont.txt"] } as never),
        task("dependent", { deps: ["solo"], scope: ["dep.txt"] } as never),
      ],
      script: (harness) => {
        scriptImplement(
          harness,
          "solo",
          null,
          "upscope",
          "nothing fits the seam yet",
        );
        scriptApprove(harness, "solo");
        scriptPmNote(harness, "solo");
        scriptImplement(harness, "cont", "cont.txt", "done", "continued");
        scriptApprove(harness, "cont");
        scriptImplement(harness, "dependent", "dep.txt", "done", "done");
        scriptApprove(harness, "dependent");
      },
      assert: ({ checkout, records, state }) => {
        // Nothing mergeable: the approved empty delivery finishes
        // (agentic-disposition-fulfillment), branch kept, and the remainder
        // concern still records the seam, branch and head for the base:
        // continuation.
        expect(state.tasks.solo!.status).toBe("finished");
        const concern = records.find((r) => r.step === "upscope-concern");
        expect(concern?.outcome?.concerns[0]?.kind).toBe("upscope");
        expect(concern?.outcome?.concerns[0]?.evidence).toContain(
          "seam solo; branch ",
        );

        // The base: continuation stays ready for a later iteration, but the
        // dependent (deps: solo) merges in this same iteration: the finished
        // slug unblocks dependents, and only the kept-branch continuation
        // has nothing to dispatch this iteration.
        expect(state.tasks.cont!.status).toBe("ready");
        expect(state.tasks.dependent!.status).toBe("merged");
        expect(fs.existsSync(path.join(checkout, "cont.txt"))).toBe(false);
        expect(fs.existsSync(path.join(checkout, "dep.txt"))).toBe(true);
      },
    });
  });
});

describe("legacy upscope park stores", () => {
  it("derives a HEAD-written upscope park unchanged", () => {
    const records = [
      rec(1, {
        slug: "a",
        outcome: {
          ending: { ending: "integrate", upscope: "needs a second seam" },
          summary: "needs a second seam",
          concerns: [],
          forward: [],
        },
      }),
      script(2, {
        slug: "a",
        step: "park",
        ok: true,
        cause: { kind: "upscope", detail: "needs a second seam" },
      }),
    ];
    const state = derive([task("a")], records);
    expect(state.tasks.a!.status).toBe("parked");
    expect(state.tasks.a!.cause).toEqual({
      kind: "upscope",
      detail: "needs a second seam",
    });
  });

  it("parses a stored upscope park record and remainder concern", () => {
    const park = stepRecordSchema.safeParse({
      seq: 2,
      iteration: 1,
      slug: "a",
      step: "park",
      round: 1,
      actor: "script",
      startedAt: new Date(0).toISOString(),
      endedAt: new Date(1).toISOString(),
      ok: true,
      cause: { kind: "upscope", detail: "needs a second seam" },
    });
    expect(park.success).toBe(true);
    const concern = stepRecordSchema.safeParse({
      seq: 3,
      iteration: 1,
      slug: "a",
      step: "upscope-concern",
      round: 1,
      actor: "script",
      startedAt: new Date(0).toISOString(),
      endedAt: new Date(1).toISOString(),
      ok: true,
      outcome: {
        status: "done",
        summary: "upscope remainder for a: second seam",
        concerns: [
          {
            kind: "upscope",
            text: "upscope remainder for a: second seam",
            evidence: "seam a; branch b; head h",
          },
        ],
        forward: [],
      },
    });
    expect(concern.success).toBe(true);
  });
});

describe("upscope escalation across iterations", () => {
  const raise = rec(1, {
    iteration: 1,
    slug: "solo",
    step: "implement",
    commit: "abc123",
    outcome: {
      ending: { ending: "integrate", upscope: "two seams, not one" },
      summary: "two seams, not one",
      concerns: [
        {
          kind: "risk",
          text: "split needed",
          evidence: "solo.txt",
        },
      ],
      forward: [],
    },
  });
  const contextWith = (records: ReturnType<typeof rec>[]): ConsultContext =>
    ({
      records,
      iteration: 2,
      runtime: {
        paths: { goalDir: "/tmp/demo", goalCheckout: "/tmp/demo/checkout" },
      },
      state: { tasks: { solo: { commit: "abc123" } } },
    }) as unknown as ConsultContext;

  const decisionAt = (seq: number, iteration: number, summary: string) =>
    rec(seq, {
      iteration,
      slug: undefined,
      step: "architect",
      outcome: {
        status: "done",
        summary,
        concerns: [],
        forward: [],
        decision: "continue",
      },
    });

  it("reaches a consult in iteration N+1", () => {
    expect(upscopeEscalation(contextWith([raise]))).toMatchObject({
      slug: "solo",
      summary: "two seams, not one",
      head: "abc123",
      branch: "factory-task/demo/solo",
      concerns: [{ text: "split needed" }],
    });
  });

  it("is consumed once an architect decision follows the raise", () => {
    expect(
      upscopeEscalation(contextWith([raise, decisionAt(2, 2, "planned")])),
    ).toBeUndefined();
  });

  it("escalates a stop park even after an earlier architect decision", () => {
    const prior = decisionAt(1, 1, "earlier plan");
    const risk = {
      kind: "risk" as const,
      text: "missing seam",
      evidence: "solo.txt",
    };
    const blocked = rec(2, {
      iteration: 2,
      slug: "solo",
      step: "implement",
      commit: "deadbeef",
      outcome: {
        ending: { ending: "no-commit", why: "blocked", note: "missing seam" },
        summary: "missing seam",
        concerns: [risk],
        forward: [],
      },
    });
    const concern = script(3, {
      iteration: 2,
      slug: "solo",
      step: "task-ending-concern",
      ok: true,
      outcome: {
        status: "done",
        summary: "blocked: missing seam",
        concerns: [risk],
        forward: [],
      },
    });
    const park = script(4, {
      iteration: 2,
      slug: "solo",
      step: "park",
      ok: true,
      cause: { kind: "blocked", detail: "missing seam" },
      parkEvidence: { commit: "deadbeef", seq: 2 },
    });
    expect(
      upscopeEscalation(contextWith([prior, blocked, concern, park])),
    ).toMatchObject({
      slug: "solo",
      class: "bigger",
      branch: "factory-task/demo/solo",
      head: "deadbeef",
      summary: "blocked: missing seam",
      concerns: [risk],
    });
    const consumed = decisionAt(5, 3, "replanned after stop");
    expect(
      upscopeEscalation(contextWith([prior, blocked, concern, park, consumed])),
    ).toBeUndefined();
  });
});
