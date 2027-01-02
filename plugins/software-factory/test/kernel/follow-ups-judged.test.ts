import { describe, expect, it } from "bun:test";
import { recordedConcernId } from "../../src/core/concerns.js";
import { CICD_REPAIR_TYPE } from "../../src/kernel/cicd-repair-types.js";
import { deriveConcerns } from "../../src/kernel/concern-dispositions.js";
import { derive } from "../../src/kernel/derive.js";
import {
  followUpReviewBrief,
  followUpReviewVerdicts,
  followUpShrinkNote,
  isFirstSimpleUpscope,
  isMissingFollowUpReviewFinding,
  missingFollowUpReviewFinding,
  needsFollowUpReview,
  waitingFollowUps,
} from "../../src/kernel/follow-up-review.js";
import { validatePlanCheck } from "../../src/kernel/plan-check-outcome.js";
import { FOLD_VALIDITY_ASK } from "../../src/kernel/pm/concern-fold.js";
import { concernWrites } from "../../src/kernel/pm/routes/concern-funnel.js";
import { stepRecordSchema } from "../../src/kernel/record-schema.js";
import { TECH_LEAD_STEP } from "../../src/kernel/steps.js";
import { parseTaskFile, renderTaskFile } from "../../src/kernel/tasks.js";
import type { StepRecord } from "../../src/kernel/types.js";
import { rec, task } from "./helpers.js";
import { outcome } from "./test-env.js";

function raiseRecord(
  seq: number,
  slug: string,
  kind: "risk" | "upscope",
  text: string,
  evidence = "src/a.ts:10",
): { record: StepRecord; id: string } {
  const id = recordedConcernId({ kind, text });
  const record = rec(seq, {
    slug,
    step: "implement",
    outcome: outcome({
      ending: { ending: "integrate" },
      concerns: [{ kind, text, evidence }],
    }),
  });
  return { record, id };
}

function techLeadRecord(
  seq: number,
  slugs: string[],
  reviews: {
    slug: string;
    action: "keep" | "shrink" | "drop";
    reason: string;
  }[],
  opts: {
    ended?: boolean;
    outage?: boolean;
    verdict?: "progress" | "architect";
    origin?: "follow-up-review" | "wave-end";
  } = {},
): StepRecord {
  const ended = opts.ended ?? true;
  const outage = opts.outage ?? false;
  return rec(seq, {
    actor: "agent",
    step: TECH_LEAD_STEP,
    planCheckOrigin: opts.origin ?? "follow-up-review",
    followUpReviewSlugs: slugs,
    endedAt: ended ? "2026-12-31T10:00:00Z" : undefined,
    stop: outage
      ? { kind: "infra", cause: "network", details: "connection reset" }
      : { kind: "done" },
    outcome: outage
      ? undefined
      : outcome({
          planCheck: {
            verdict: opts.verdict ?? "progress",
            evidence: [],
            followUps: [],
            concerns: [],
            followUpReviews: reviews,
          },
        }),
  });
}

describe("simpleUpscope frontmatter", () => {
  it("round-trips simpleUpscope and keeps legacy files without it readable", () => {
    const legacy = task("legacy", { source: "plan" });
    const parsedLegacy = parseTaskFile(renderTaskFile(legacy), "legacy");
    expect(parsedLegacy.simpleUpscope).toBeUndefined();

    const marked = task("simple-u", {
      source: "concern: 1",
      simpleUpscope: true,
    });
    const rendered = renderTaskFile(marked);
    expect(rendered).toContain("simpleUpscope: true");
    const parsed = parseTaskFile(rendered, "simple-u");
    expect(parsed.simpleUpscope).toBe(true);
  });

  it("rejects non-boolean simpleUpscope values", () => {
    expect(() =>
      parseTaskFile(
        `---\nslug: bad\ntitle: Bad\ndeps: []\nsimpleUpscope: "yes"\n---\n\nbody\n`,
        "bad",
      ),
    ).toThrow('frontmatter "simpleUpscope" must be a boolean');
  });
});

describe("needsFollowUpReview and exempt tasks", () => {
  it("holds PM concern follow-ups and exempts simple first upscope, repair, steer, and tech lead tasks", () => {
    const first = raiseRecord(1, "alpha", "upscope", "extra validation");
    const risk = raiseRecord(2, "beta", "risk", "retry race condition");
    const second = raiseRecord(3, "u-first", "upscope", "second layer cleanup");
    const tasks = [
      task("alpha"),
      task("beta"),
      task("follow-risk", {
        source: "concern: 1",
        milestone: "m1",
        concerns: [risk.id],
      }),
      task("u-first", {
        source: "concern: 1",
        milestone: "m1",
        concerns: [first.id],
        simpleUpscope: true,
      }),
      task("u-second", {
        source: "concern: 1",
        milestone: "m1",
        concerns: [second.id],
        simpleUpscope: true,
      }),
      task("false-simple", {
        source: "concern: 1",
        milestone: "m1",
        concerns: [risk.id],
        simpleUpscope: true,
      }),
      task("repair-1", {
        source: "concern: 1",
        type: CICD_REPAIR_TYPE,
        concerns: [risk.id],
      }),
      task("steer-1", { source: "steer: s1", concerns: [risk.id] }),
      task("tech-lead-1", { source: "plan-check: 1", concerns: [risk.id] }),
    ];
    const records = [first.record, risk.record, second.record];
    const bySlug = new Map(tasks.map((t) => [t.slug, t]));

    expect(
      needsFollowUpReview(bySlug.get("follow-risk")!, tasks, records),
    ).toBe(true);
    expect(isFirstSimpleUpscope(bySlug.get("u-first")!, tasks, records)).toBe(
      true,
    );
    expect(needsFollowUpReview(bySlug.get("u-first")!, tasks, records)).toBe(
      false,
    );
    // A second upscope in one chain stays gated even when marked simpleUpscope.
    expect(isFirstSimpleUpscope(bySlug.get("u-second")!, tasks, records)).toBe(
      false,
    );
    expect(needsFollowUpReview(bySlug.get("u-second")!, tasks, records)).toBe(
      true,
    );
    // A non-upscope concern cannot bypass the tech lead with simpleUpscope.
    expect(
      isFirstSimpleUpscope(bySlug.get("false-simple")!, tasks, records),
    ).toBe(false);
    expect(
      needsFollowUpReview(bySlug.get("false-simple")!, tasks, records),
    ).toBe(true);
    // Exempt origins start immediately.
    expect(needsFollowUpReview(bySlug.get("repair-1")!, tasks, records)).toBe(
      false,
    );
    expect(needsFollowUpReview(bySlug.get("steer-1")!, tasks, records)).toBe(
      false,
    );
    expect(
      needsFollowUpReview(bySlug.get("tech-lead-1")!, tasks, records),
    ).toBe(false);
  });

  it("validates simpleUpscope in concernWrites against concern kind and chain", () => {
    const first = raiseRecord(1, "alpha", "upscope", "small cleanup");
    const risk = raiseRecord(2, "alpha", "risk", "unbounded queue");
    const second = raiseRecord(3, "u1", "upscope", "nested extra");
    const body = (text: string) => `${text}\n${FOLD_VALIDITY_ASK}\n`;
    const u1 = task("u1", {
      source: "concern: 1",
      milestone: "m1",
      concerns: [first.id],
      simpleUpscope: true,
      body: body("small cleanup"),
    });
    const u2 = task("u2", {
      source: "concern: 1",
      milestone: "m1",
      concerns: [second.id],
      simpleUpscope: true,
      body: body("nested extra"),
    });
    const badRisk = task("r1", {
      source: "concern: 1",
      milestone: "m1",
      concerns: [risk.id],
      simpleUpscope: true,
      body: body("unbounded queue"),
    });
    const records = [first.record, risk.record, second.record];
    const state = derive([u1, u2, badRisk], records);
    const writes = concernWrites({
      iteration: 1,
      state,
      before: new Map(),
      tasks: [u1, u2, badRisk],
      keys: new Set([first.id, risk.id, second.id]),
      texts: new Map([
        [first.id, "small cleanup"],
        [risk.id, "unbounded queue"],
        [second.id, "nested extra"],
      ]),
      records,
      taskTypes: undefined,
    });
    expect(writes.findings.some((f) => f.includes('"u1"'))).toBe(false);
    expect(
      writes.findings.some(
        (f) => f.includes('"u2"') && f.includes("second upscope"),
      ),
    ).toBe(true);
    expect(
      writes.findings.some(
        (f) => f.includes('"r1"') && f.includes("only valid for an upscope"),
      ),
    ).toBe(true);
  });
});

describe("follow-up review verdicts, release scoping, and restart safety", () => {
  it("releases only slugs named on the ended tech lead record, not later tasks", () => {
    const risk = raiseRecord(1, "alpha", "risk", "leak on error");
    const tasks = [
      task("alpha"),
      task("f-a", {
        source: "concern: 1",
        milestone: "m1",
        concerns: [risk.id],
      }),
      task("f-b", {
        source: "concern: 1",
        milestone: "m1",
        concerns: [risk.id],
      }),
      task("f-c", {
        source: "concern: 1",
        milestone: "m1",
        concerns: [risk.id],
      }),
    ];
    const check = techLeadRecord(
      2,
      ["f-a", "f-b"],
      [
        { slug: "f-a", action: "shrink", reason: "fix leak only" },
        // f-b omitted even after reminder -> counts as not run and releases
      ],
    );
    const records = [risk.record, check];
    const verdicts = followUpReviewVerdicts(records);
    expect(verdicts.get("f-a")).toEqual({
      action: "shrink",
      reason: "fix leak only",
      seq: 2,
    });
    expect(verdicts.get("f-b")?.action).toBe("not-run");
    expect(verdicts.has("f-c")).toBe(false);
    expect(followUpShrinkNote(records, "f-a")).toBe("fix leak only");
    expect(followUpShrinkNote(records, "f-b")).toBeUndefined();

    // Only f-c still waits.
    expect(waitingFollowUps(tasks, records).map((t) => t.slug)).toEqual([
      "f-c",
    ]);
    // Schema accepts the new record fields and legacy records without them.
    expect(stepRecordSchema.safeParse(check).success).toBe(true);
    expect(stepRecordSchema.safeParse(risk.record).success).toBe(true);
  });

  it("releases named slugs after an outage not run, never while unended", () => {
    const risk = raiseRecord(1, "alpha", "risk", "stale lock");
    const tasks = [
      task("alpha"),
      task("f-wait", {
        source: "concern: 1",
        milestone: "m1",
        concerns: [risk.id],
      }),
    ];
    const unended = techLeadRecord(2, ["f-wait"], [], { ended: false });
    expect(
      waitingFollowUps(tasks, [risk.record, unended]).map((t) => t.slug),
    ).toEqual(["f-wait"]);

    const notRun = techLeadRecord(3, ["f-wait"], [], { outage: true });
    const afterRestart = [risk.record, notRun];
    expect(followUpReviewVerdicts(afterRestart).get("f-wait")?.action).toBe(
      "not-run",
    );
    expect(waitingFollowUps(tasks, afterRestart)).toEqual([]);
  });

  it("uses the final leg verdict after an outage retry leg for drop and shrink", () => {
    const dropRisk = raiseRecord(1, "alpha", "risk", "drop after retry");
    const shrinkRisk = raiseRecord(2, "alpha", "risk", "shrink after retry");
    const tasks = [
      task("alpha"),
      task("f-drop", {
        source: "concern: 1",
        milestone: "m1",
        concerns: [dropRisk.id],
      }),
      task("f-shrink", {
        source: "concern: 1",
        milestone: "m1",
        concerns: [shrinkRisk.id],
      }),
      task("after-drop", { source: "plan", deps: ["f-drop"] }),
    ];
    const leg1 = techLeadRecord(3, ["f-drop", "f-shrink"], [], {
      outage: true,
    });
    const leg2 = techLeadRecord(
      4,
      ["f-drop", "f-shrink"],
      [
        { slug: "f-drop", action: "drop", reason: "already covered" },
        { slug: "f-shrink", action: "shrink", reason: "guard empty input" },
      ],
    );

    const records = [dropRisk.record, shrinkRisk.record, leg1, leg2];
    const verdicts = followUpReviewVerdicts(records);
    expect(verdicts.get("f-drop")).toEqual({
      action: "drop",
      reason: "already covered",
      seq: 4,
    });
    expect(verdicts.get("f-shrink")).toEqual({
      action: "shrink",
      reason: "guard empty input",
      seq: 4,
    });
    expect(followUpShrinkNote(records, "f-shrink")).toBe("guard empty input");

    const state = derive(tasks, records);
    expect(state.tasks["f-drop"]?.status).toBe("finished");
    expect(state.tasks["after-drop"]?.status).toBe("ready");
    const { dispositions } = deriveConcerns(records, { tasks });
    expect(dispositions.get(dropRisk.id)?.kind).toBe("dismissed");

    // A lone outage leg (no retry leg after a restart) still releases as not-run.
    const loneOutage = [dropRisk.record, shrinkRisk.record, leg1];
    expect(followUpReviewVerdicts(loneOutage).get("f-drop")).toMatchObject({
      action: "not-run",
      seq: 3,
    });
    expect(waitingFollowUps(tasks, loneOutage)).toEqual([]);
  });

  it("closes a dropped task as finished, dismisses its sole concern, and frees dependents", () => {
    const risk = raiseRecord(1, "alpha", "risk", "speculative abstraction");
    const shared = raiseRecord(2, "alpha", "risk", "shared issue");
    const tasks = [
      task("alpha"),
      task("dropped", {
        source: "concern: 1",
        milestone: "m1",
        concerns: [risk.id, shared.id],
      }),
      task("downstream", { source: "plan", deps: ["dropped"] }),
      task("other-owner", {
        source: "plan",
        concerns: [shared.id],
      }),
    ];
    const drop = techLeadRecord(
      3,
      ["dropped"],
      [
        {
          slug: "dropped",
          action: "drop",
          reason: "nothing breaks without it",
        },
      ],
    );
    const records = [risk.record, shared.record, drop];
    const state = derive(tasks, records);
    expect(state.tasks.dropped?.status).toBe("finished");
    expect(state.tasks.dropped?.cause?.detail).toContain(
      "dropped by tech lead: nothing breaks without it",
    );
    expect(state.tasks.downstream?.status).toBe("ready");

    const { dispositions } = deriveConcerns(records, { tasks });
    expect(dispositions.get(risk.id)?.kind).toBe("dismissed");
    expect(dispositions.get(shared.id)?.kind).toBe("task");
    expect(dispositions.get(shared.id)?.slug).toBe("other-owner");
  });

  it("builds a brief carrying the source concern and earlier follow-ups on the topic", () => {
    const risk = raiseRecord(1, "alpha", "risk", "duplicate retry");
    const earlier = task("f-old", {
      source: "concern: 1",
      milestone: "m1",
      concerns: [risk.id],
    });
    const waiting = task("f-new", {
      source: "concern: 1",
      milestone: "m1",
      concerns: [risk.id],
    });
    const records = [
      risk.record,
      techLeadRecord(
        2,
        ["f-old"],
        [{ slug: "f-old", action: "drop", reason: "already handled" }],
      ),
    ];
    const brief = followUpReviewBrief([waiting], [earlier, waiting], records);
    expect(brief).toContain("f-new");
    expect(brief).toContain(risk.id);
    expect(brief).toContain("duplicate retry");
    expect(brief).toContain("f-old");
    expect(brief).toContain("drop");
    expect(brief).toContain("already handled");
  });

  it("emits reminder findings for omitted waiting slugs and rejects duplicates or extras", () => {
    const findings = validatePlanCheck(
      [],
      outcome({
        planCheck: {
          verdict: "progress",
          evidence: [],
          followUps: [],
          concerns: [],
          followUpReviews: [
            { slug: "a", action: "keep", reason: "defect" },
            { slug: "a", action: "drop", reason: "dup" },
            { slug: "extra", action: "drop", reason: "not waiting" },
          ],
        },
      }),
      undefined,
      new Set(),
      new Set(["a", "b"]),
    );
    expect(findings.some((f) => f.includes("named twice"))).toBe(true);
    expect(findings.some((f) => f.includes('"extra"'))).toBe(true);
    expect(findings).toContain(missingFollowUpReviewFinding("b"));
    expect(
      isMissingFollowUpReviewFinding(missingFollowUpReviewFinding("b")),
    ).toBe(true);
  });
});
