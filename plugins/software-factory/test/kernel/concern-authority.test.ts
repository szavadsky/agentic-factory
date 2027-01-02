/**
 * The open queue and architect delivery are separate views: an undisposed
 * concern is listed for the reviewer, PM or tech lead that must judge it
 * next, and only an explicit upward referral (a PM forward/block hold, or
 * the kernel's second-upscope send-on) reaches the architect pack.
 */

import { describe, expect, it } from "bun:test";
import { recordedConcernId } from "../../src/core/concerns.js";
import { deriveConcerns } from "../../src/kernel/concern-dispositions.js";
import { forwardedPreviewLine } from "../../src/kernel/context-pack/bounds.js";
import { funnelSections } from "../../src/kernel/context-pack/funnel.js";
import { partitionConcerns } from "../../src/kernel/context-pack/misc.js";
import type { ConcernScope } from "../../src/kernel/context-pack/types.js";
import { TECH_LEAD_STEP } from "../../src/kernel/plan-check.js";
import { techLeadConcernBatch } from "../../src/kernel/plan-check-concerns.js";
import { concernsToJudge } from "../../src/kernel/pm/holds.js";
import type { Hold } from "../../src/kernel/mailbox/types.js";
import type { StepRecord, TaskFile } from "../../src/kernel/types.js";
import { raisedRecord } from "./concern-fixtures.js";
import { rec, task } from "./helpers.js";
import { shippedFlows } from "./shipped-flows.js";

const RISK = {
  kind: "risk",
  text: "cross-layer risk",
} as const;
const RISK_ID = recordedConcernId(RISK);
const OWNER_RISK = {
  kind: "risk",
  text: "owner-decided risk",
} as const;
const OWNER_ID = recordedConcernId(OWNER_RISK);
const DEBT_TEXT = "tidy the local helper";

function funnel(
  records: readonly StepRecord[],
  tasks: readonly TaskFile[],
  scope: ConcernScope = {},
  debtRecords: readonly StepRecord[] = [],
) {
  return funnelSections({
    concernRecords: records,
    debtRecords,
    tasks,
    scope,
    planText: "",
  });
}

function forwardedIds(
  records: readonly StepRecord[],
  tasks: readonly TaskFile[],
  scope: ConcernScope = {},
): string[] {
  return funnel(records, tasks, scope).forwarded.map((c) => c.id);
}

const forwardHold = (id: string): Hold[] => [
  { steer: id, slugs: [], goal: false },
];

describe("unjudged concerns stay in the open queue, out of the architect pack", () => {
  it("excludes a bare implementer raise the reviewer did not dismiss", () => {
    const tasks = [task("alpha")];
    const records = [
      raisedRecord(1, "alpha", RISK),
      rec(2, {
        slug: "alpha",
        step: "review",
        outcome: {
          ending: { ending: "integrate" },
          summary: "approved",
          concerns: [],
          forward: [],
          verdict: "approve",
        },
      }),
    ];
    // Still queued for the PM/tech lead judgment; never delivered raw.
    expect(partitionConcerns(records, { tasks }).open.map((c) => c.id)).toEqual(
      [RISK_ID],
    );
    expect(
      concernsToJudge(records, new Set(), tasks, shippedFlows()).map(
        (c) => c.id,
      ),
    ).toEqual([RISK_ID]);
    expect(forwardedIds(records, tasks)).toEqual([]);
  });

  it("keeps a concern pending when the PM judgment failed", () => {
    const tasks = [task("alpha")];
    const records = [
      raisedRecord(1, "alpha", RISK),
      rec(2, {
        slug: "alpha",
        step: "review",
        outcome: {
          ending: { ending: "integrate" },
          summary: "approved",
          concerns: [],
          forward: [],
          verdict: "approve",
        },
      }),
      rec(3, { slug: undefined, step: "pm", outcome: undefined }),
    ];
    expect(forwardedIds(records, tasks)).toEqual([]);
    expect(
      concernsToJudge(records, new Set(), tasks, shippedFlows()).map(
        (c) => c.id,
      ),
    ).toEqual([RISK_ID]);
  });

  it("holds a concern back from the PM when the reviewer turn failed without answering", () => {
    const tasks = [task("alpha")];
    const records = [
      raisedRecord(1, "alpha", RISK),
      rec(2, { slug: "alpha", step: "review", outcome: undefined }),
    ];
    expect(forwardedIds(records, tasks)).toEqual([]);
    expect(concernsToJudge(records, new Set(), tasks, shippedFlows())).toEqual(
      [],
    );
  });

  it("keeps a concern listed for the next check when the tech lead judgment failed", () => {
    const tasks = [task("alpha")];
    const records = [
      raisedRecord(1, "alpha", RISK),
      rec(2, { slug: undefined, step: TECH_LEAD_STEP, outcome: undefined }),
    ];
    expect(forwardedIds(records, tasks)).toEqual([]);
    expect([...techLeadConcernBatch(records, tasks, []).ids]).toEqual([
      RISK_ID,
    ]);
  });

  it("excludes concerns the tech lead or PM assigned downward to a task", () => {
    const tasks = [task("alpha")];
    const records = [
      raisedRecord(1, "alpha", RISK),
      rec(2, {
        slug: undefined,
        step: TECH_LEAD_STEP,
        outcome: {
          status: "done",
          summary: "x",
          concerns: [],
          forward: [],
          planCheck: {
            verdict: "progress",
            evidence: [],
            followUps: [],
            concerns: [
              { id: RISK_ID, action: "task", slug: "fix-it", reason: "do it" },
            ],
          },
        },
      }),
    ];
    expect(forwardedIds(records, tasks)).toEqual([]);
    expect(partitionConcerns(records, { tasks }).open.map((c) => c.id)).toEqual(
      [RISK_ID],
    );
  });

  it("leaves open debt visible in the pack while the unjudged concern waits", () => {
    const tasks = [task("alpha")];
    const records = [raisedRecord(1, "alpha", RISK)];
    const debts = [
      raisedRecord(1, "alpha", {
        kind: "debt",
        text: DEBT_TEXT,
      }),
    ];
    const pack = funnel(records, tasks, {}, debts);
    expect(pack.forwarded).toEqual([]);
    expect(pack.debts.map((d) => d.text)).toEqual([DEBT_TEXT]);
  });
});

describe("explicit referrals reach the architect pack", () => {
  it("delivers a PM forward, and a PM block, once per evidence epoch", () => {
    const tasks = [task("alpha")];
    const raise = raisedRecord(1, "alpha", RISK);
    expect(
      forwardedIds([raise], tasks, { holds: forwardHold(RISK_ID) }),
    ).toEqual([RISK_ID]);
    expect(
      forwardedIds([raise], tasks, {
        holds: [{ steer: RISK_ID, slugs: ["beta"], goal: false }] as Hold[],
      }),
    ).toEqual([RISK_ID]);
    // Shown by an architect turn: not brought again until a later raise.
    const shown = [
      raise,
      rec(2, {
        slug: undefined,
        step: "architect",
        architect: "main",
        shownConcerns: [RISK_ID],
        outcome: { status: "done", summary: "seen", concerns: [], forward: [] },
      }),
    ];
    // The turn disposed the concern its pack showed.
    expect(forwardedIds(shown, tasks, { holds: forwardHold(RISK_ID) })).toEqual(
      [],
    );
  });

  it("brings a referral once until a fresh raise with new evidence", () => {
    const tasks = [task("alpha")];
    const raise = raisedRecord(1, "alpha", OWNER_RISK);
    const shown = [
      raise,
      rec(2, {
        slug: undefined,
        step: "architect",
        architect: "main",
        shownConcerns: [OWNER_ID],
        outcome: { status: "done", summary: "seen", concerns: [], forward: [] },
      }),
    ];
    const holds = forwardHold(OWNER_ID);
    expect(forwardedIds([raise], tasks, { holds })).toEqual([OWNER_ID]);
    expect(forwardedIds(shown, tasks, { holds })).toEqual([]);
    // Same evidence keeps the addressed disposition.
    expect(
      forwardedIds([...shown, raisedRecord(3, "alpha", OWNER_RISK)], tasks, {
        holds,
      }),
    ).toEqual([]);
    // New evidence reopens the concern for the next consult.
    expect(
      forwardedIds(
        [
          ...shown,
          raisedRecord(4, "alpha", {
            ...OWNER_RISK,
            evidence: "src/new-evidence.ts:1",
          }),
        ],
        tasks,
        { holds },
      ),
    ).toEqual([OWNER_ID]);
  });

  it("keeps a chained second upscope out of the architect pack until the tech lead refers or dismisses it", () => {
    const raiseA = raisedRecord(1, "a", {
      kind: "upscope",
      text: "upscope remainder for a: second seam",
    });
    const raiseB = raisedRecord(2, "b", {
      kind: "upscope",
      text: "upscope remainder for b: third seam",
    });
    const idB = recordedConcernId({
      kind: "upscope",
      text: "upscope remainder for b: third seam",
    });
    const tasks = [task("a"), task("b", { base: "a" })];
    const chained = [raiseA, raiseB];
    // No tech lead judgment yet: the chained raise is not sent on past the PM.
    expect(forwardedIds(chained, tasks)).toEqual([]);
    // A failed tech lead judgment likewise leaves it out of the architect pack.
    const techLeadFailed = [
      ...chained,
      rec(3, { slug: undefined, step: TECH_LEAD_STEP, outcome: undefined }),
    ];
    expect(forwardedIds(techLeadFailed, tasks)).toEqual([]);

    const judgedByTechLead = (
      action: "architect" | "dismiss",
      reason: string,
    ) =>
      rec(3, {
        slug: undefined,
        step: TECH_LEAD_STEP,
        outcome: {
          status: "done",
          summary: "x",
          concerns: [],
          forward: [],
          planCheck: {
            verdict: "progress",
            evidence: [],
            followUps: [],
            concerns: [{ id: idB, action, reason }],
          },
        },
      });

    // A tech lead `architect` entry is the explicit referral: delivered once,
    // with its disposition carrying the tech lead's reason.
    const referred = [
      ...chained,
      judgedByTechLead("architect", "escalate the third seam"),
    ];
    const delivered = funnel(referred, tasks).forwarded;
    expect(delivered.map((c) => c.id)).toEqual([idB]);
    expect(
      deriveConcerns(referred, { tasks }).dispositions.get(idB),
    ).toMatchObject({ kind: "architect", reason: "escalate the third seam" });
    const entry = delivered.find((c) => c.id === idB);
    expect(entry?.reason).toEqual("escalate the third seam");
    if (entry) {
      expect(
        forwardedPreviewLine(entry, [], "/goal/iterations/2/context-data.json"),
      ).toContain("decision: escalate the third seam");
    }
    // Re-deriving the pack (as on resume) does not consume or duplicate it.
    expect(forwardedIds(referred, tasks)).toEqual([idB]);
    // Gone once an architect turn has shown it, including on re-derivation.
    const shown = [
      ...referred,
      rec(4, {
        slug: undefined,
        step: "architect",
        architect: "main",
        shownConcerns: [idB],
        outcome: { status: "done", summary: "seen", concerns: [], forward: [] },
      }),
    ];
    expect(forwardedIds(shown, tasks)).toEqual([]);
    expect(forwardedIds(shown, tasks)).toEqual([]);
    // The escalation is delivered upward, not back to the PM queue, so
    // no PM fold or close can preempt it before the architect sees it.
    expect(
      concernsToJudge(referred, new Set(), tasks, shippedFlows()).map(
        (c) => c.id,
      ),
    ).not.toContain(idB);

    // A tech lead `dismiss` entry closes it instead: not forwarded, and its
    // disposition is `dismissed` rather than an upward referral.
    const dismissed = [
      ...chained,
      judgedByTechLead("dismiss", "handled downstream"),
    ];
    expect(forwardedIds(dismissed, tasks)).toEqual([]);
    expect(
      partitionConcerns(dismissed, { tasks }).open.map((c) => c.id),
    ).not.toContain(idB);
    expect(
      partitionConcerns(dismissed, { tasks }).dispositions.get(idB)?.kind,
    ).toBe("dismissed");
    // A citing task cannot fold over either terminal tech lead judgment.
    const citingTasks = [...tasks, task("citer", { concerns: [idB] })];
    expect(
      deriveConcerns(referred, { tasks: citingTasks }).dispositions.get(idB)
        ?.kind,
    ).toBe("architect");
    expect(
      deriveConcerns(dismissed, { tasks: citingTasks }).dispositions.get(idB)
        ?.kind,
    ).toBe("dismissed");
  });

  it("delivers a subarchitect's report concern to the goal pack without a PM hold", () => {
    const tasks = [task("alpha", { epic: "e1" })];
    const report = rec(1, {
      slug: undefined,
      step: "subarchitect",
      architect: "e1",
      outcome: {
        status: "done",
        summary: "alpha reports upward",
        concerns: [OWNER_RISK],
        forward: [],
        decision: "continue",
      },
    });
    // The report pass is the referral: upward travel needs no PM hold,
    // and the concern never comes back down as its own epic's input.
    expect(
      forwardedIds([report], tasks, { audience: { kind: "goal" } }),
    ).toEqual([OWNER_ID]);
    expect(
      forwardedIds([report], tasks, {
        audience: { kind: "epic", epic: "e1" },
      }),
    ).toEqual([]);
    // Brought once per evidence epoch at the goal audience.
    const shown = [
      report,
      rec(2, {
        slug: undefined,
        step: "architect",
        architect: "main",
        shownConcerns: [OWNER_ID],
        outcome: { status: "done", summary: "seen", concerns: [], forward: [] },
      }),
    ];
    expect(forwardedIds(shown, tasks, { audience: { kind: "goal" } })).toEqual(
      [],
    );
    // A later report pass with the same evidence keeps the addressed disposition;
    // new evidence reopens it for the goal audience.
    const reportedAgain = rec(3, {
      slug: undefined,
      step: "subarchitect",
      architect: "e1",
      outcome: {
        status: "done",
        summary: "alpha reports upward again",
        concerns: [{ ...OWNER_RISK, evidence: "epic/e1:new" }],
        forward: [],
        decision: "continue",
      },
    });
    expect(
      forwardedIds([...shown, reportedAgain], tasks, {
        audience: { kind: "goal" },
      }),
    ).toEqual([OWNER_ID]);
  });

  it("keeps a subarchitect concern the tech lead assigned downward out of the goal pack", () => {
    const tasks = [task("alpha", { epic: "e1" })];
    const report = rec(1, {
      slug: undefined,
      step: "subarchitect",
      architect: "e1",
      outcome: {
        status: "done",
        summary: "alpha reports upward",
        concerns: [RISK],
        forward: [],
        decision: "continue",
      },
    });
    const judged = rec(2, {
      slug: undefined,
      step: TECH_LEAD_STEP,
      outcome: {
        status: "done",
        summary: "x",
        concerns: [],
        forward: [],
        planCheck: {
          verdict: "progress",
          evidence: [],
          followUps: [],
          concerns: [
            { id: RISK_ID, action: "task", slug: "fix-it", reason: "do it" },
          ],
        },
      },
    });
    expect(
      forwardedIds([report, judged], tasks, { audience: { kind: "goal" } }),
    ).toEqual([]);
  });

  it("keeps an epic referral inside its epic audience", () => {
    const tasks = [task("alpha", { epic: "e1" }), task("beta", { epic: "e2" })];
    const records = [raisedRecord(1, "alpha", RISK)];
    const holds = forwardHold(RISK_ID);
    expect(
      forwardedIds(records, tasks, {
        holds,
        audience: { kind: "epic", epic: "e1" },
      }),
    ).toEqual([RISK_ID]);
    expect(
      forwardedIds(records, tasks, {
        holds,
        audience: { kind: "epic", epic: "e2" },
      }),
    ).toEqual([]);
    expect(
      forwardedIds(records, tasks, {
        holds,
        audience: { kind: "goal" },
      }),
    ).toEqual([]);
  });
});
