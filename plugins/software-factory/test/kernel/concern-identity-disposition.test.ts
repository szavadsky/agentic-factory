import {
  afterAll,
  beforeAll,
  describe,
  expect,
  it,
  setDefaultTimeout,
} from "bun:test";
import type { CheckResult, Finding } from "../../src/core/checks/types.js";
import {
  legacyRecordedConcernId,
  recordedConcernId,
} from "../../src/core/concerns.js";
import {
  forwardedConcerns,
  openConcerns,
} from "../../src/kernel/context-pack.js";
import {
  deriveConcerns,
  undisposedConcerns,
} from "../../src/kernel/concern-dispositions.js";
import { openDebts } from "../../src/kernel/derive.js";
import { PLAN_CHECK_STEP } from "../../src/kernel/plan-check.js";
import type { StepRecord } from "../../src/kernel/types.js";
import {
  buildScaleFixture,
  type ScaleFixture,
} from "../helpers/scale-fixture.js";
import { rec, script, task } from "./helpers.js";
import { outcome } from "./test-env.js";
if (process.platform === "win32") setDefaultTimeout(120_000);

const TEXT = "the retry window drops head names";

function raised(
  seq: number,
  slug: string,
  patch: Record<string, unknown> = {},
): StepRecord {
  return rec(seq, {
    slug,
    step: "implement",
    outcome: outcome({
      summary: `${slug} shipped`,
      concerns: [
        {
          kind: "risk",
          calibration: "architect",
          text: TEXT,
          evidence: "src/retry.ts:10",
          ...patch,
        },
      ],
    }),
  });
}

function reviewDismiss(
  seq: number,
  slug: string,
  patch: Record<string, unknown> = {},
): StepRecord {
  return rec(seq, {
    slug,
    step: "review",
    outcome: outcome({
      summary: "reviewed",
      verdict: "approve",
      concerns: [
        {
          kind: "risk",
          calibration: "architect",
          text: TEXT,
          dismiss: "immaterial",
          ...patch,
        },
      ],
    }),
  });
}

describe("concern identity", () => {
  it("counts a re-raise with different evidence and task as one concern with both raisers", () => {
    const records = [
      raised(1, "alpha"),
      raised(2, "beta", { evidence: "src/retry.ts:42" }),
      raised(3, "beta", { evidence: "another log line" }),
    ];
    const open = openConcerns(records);
    expect(open.map((c) => c.id)).toEqual([
      recordedConcernId({ kind: "risk", text: TEXT }),
    ]);
    expect(open[0]?.occurrences).toBe(3);
    const [undisposed] = undisposedConcerns(records);
    expect(undisposed?.raisers.map((r) => r.slug)).toEqual([
      "alpha",
      "beta",
      "beta",
    ]);
    expect(undisposed?.raisers.map((r) => r.seq)).toEqual([1, 2, 3]);
  });

  it("normalizes case and whitespace into the same identity", () => {
    const records = [
      raised(1, "alpha"),
      raised(2, "beta", { text: "  The Retry   Window Drops Head Names " }),
    ];
    expect(openConcerns(records)).toHaveLength(1);
    expect(openConcerns(records)[0]?.occurrences).toBe(2);
  });

  it("keeps a forward line as one architect-calibrated undisposed concern", () => {
    const records = [
      rec(1, {
        slug: "alpha",
        step: "implement",
        outcome: outcome({
          summary: "shipped",
          forward: ["watch the cache warm-up on cold start"],
        }),
      }),
      rec(2, {
        slug: "beta",
        step: "implement",
        outcome: outcome({
          summary: "shipped too",
          forward: ["watch the cache warm-up on cold start"],
        }),
      }),
    ];
    const undisposed = undisposedConcerns(records);
    expect(undisposed).toHaveLength(1);
    expect(undisposed[0]?.calibration).toBe("architect");
    expect(undisposed[0]?.occurrences).toBe(2);
    // The pack forwards it and the PM judges it like any other concern.
    expect(forwardedConcerns(records).map((c) => c.text)).toEqual([
      "watch the cache warm-up on cold start",
    ]);
    expect(openConcerns(records).map((c) => c.text)).toEqual([
      "watch the cache warm-up on cold start",
    ]);
  });
});

describe("dispositions", () => {
  it("keeps a dismissed concern disposed across tasks and re-raises", () => {
    const records = [
      raised(1, "alpha"),
      reviewDismiss(2, "alpha"),
      raised(3, "beta"),
      raised(4, "alpha", { evidence: "yet another trace" }),
    ];
    expect(openConcerns(records)).toEqual([]);
    expect(undisposedConcerns(records)).toEqual([]);
    const { dispositions } = deriveConcerns(records);
    const id = recordedConcernId({ kind: "risk", text: TEXT });
    expect(dispositions.get(id)?.kind).toBe("dismissed");
    expect(dispositions.get(id)?.reason).toBe("immaterial");
  });

  it("closes a folded concern mechanically when its owning task merges, despite an identical re-raise", () => {
    const owner = task("owner", {
      concerns: [recordedConcernId({ kind: "risk", text: TEXT })],
    });
    const records = [
      raised(1, "alpha"),
      script(2, { slug: "owner", step: "merge", ok: true }),
      raised(3, "beta"),
    ];
    expect(openConcerns(records, [owner])).toEqual([]);
    const { dispositions } = deriveConcerns(records, { tasks: [owner] });
    const id = recordedConcernId({ kind: "risk", text: TEXT });
    expect(dispositions.get(id)).toMatchObject({
      kind: "addressed",
      mechanical: true,
      slug: "owner",
      factSeq: 2,
    });
  });

  it("reopens an addressed concern only with new evidence after its addressing fact", () => {
    const id = recordedConcernId({ kind: "risk", text: TEXT });
    const resolved = rec(2, {
      slug: undefined,
      step: PLAN_CHECK_STEP,
      outcome: outcome({
        planCheck: {
          verdict: "architect",
          evidence: [],
          followUps: [],
          concerns: [{ id, action: "resolve", reason: "window widened" }],
        },
      }),
    });
    const sameEvidence = [raised(1, "alpha"), resolved, raised(3, "beta")];
    expect(openConcerns(sameEvidence)).toEqual([]);
    const newEvidence = [
      ...sameEvidence,
      raised(4, "gamma", { evidence: "src/retry.ts:99" }),
    ];
    const reopened = openConcerns(newEvidence);
    expect(reopened.map((c) => c.id)).toEqual([id]);
    expect(reopened[0]?.occurrences).toBe(3);
  });
});

function finding(fingerprint: string): Finding {
  return {
    check: "e2e",
    tool: "regex",
    file: "a.test.ts",
    severity: "error",
    message: `failure ${fingerprint}`,
    fingerprint,
  };
}

function gateCheck(patch: Partial<CheckResult>): CheckResult {
  return {
    name: "e2e",
    ok: false,
    summary: "1 failed",
    output: "",
    fingerprint: "fp-sum",
    ...patch,
  };
}

function gateRaised(seq: number, check: CheckResult): StepRecord {
  return rec(seq, {
    slug: undefined,
    step: "tester",
    actor: "script",
    alias: undefined,
    model: undefined,
    checks: [check],
    outcome: outcome({
      summary: "slow gates",
      concerns: [
        {
          kind: "risk",
          calibration: "architect",
          text: "slow gate e2e is red",
          evidence: "e2e",
        },
      ],
    }),
  });
}

describe("failing-check identity and mechanical close", () => {
  it("keys failing checks on gate + test identity", () => {
    const a = gateRaised(
      1,
      gateCheck({
        details: { findingSource: "regex", findings: [finding("fp-a")] },
      }),
    );
    const b = gateRaised(
      2,
      gateCheck({
        details: { findingSource: "regex", findings: [finding("fp-b")] },
      }),
    );
    const open = openConcerns([a, b]);
    expect(open).toHaveLength(2);
    expect(new Set(open.map((c) => c.id)).size).toBe(2);
    // Same test identity again: one concern, one more occurrence.
    const again = gateRaised(
      3,
      gateCheck({
        details: { findingSource: "regex", findings: [finding("fp-a")] },
      }),
    );
    const merged = openConcerns([a, b, again]);
    expect(merged).toHaveLength(2);
    expect(merged.find((c) => c.occurrences === 2)?.occurrences).toBe(2);
  });

  it("falls back to the gate script identity when the report has no test identities", () => {
    const a = gateRaised(1, gateCheck({}));
    const b = gateRaised(2, gateCheck({ summary: "still red", output: "" }));
    const open = openConcerns([a, b]);
    expect(open).toHaveLength(1);
    expect(open[0]?.occurrences).toBe(2);
    const identified = gateRaised(
      3,
      gateCheck({
        details: { findingSource: "regex", findings: [finding("fp-a")] },
      }),
    );
    expect(openConcerns([a, identified])).toHaveLength(2);
  });

  it("closes mechanically when the gate is green on a later goal-head tester run, and reopens when it fails again", () => {
    const red = gateRaised(
      1,
      gateCheck({
        details: { findingSource: "regex", findings: [finding("fp-a")] },
      }),
    );
    const green = rec(2, {
      slug: undefined,
      step: "tester",
      actor: "script",
      alias: undefined,
      model: undefined,
      checks: [gateCheck({ ok: true, summary: "pass" })],
    });
    expect(openConcerns([red, green])).toEqual([]);
    const { dispositions } = deriveConcerns([red, green]);
    const [disp] = [...dispositions.values()];
    expect(disp).toMatchObject({
      kind: "addressed",
      mechanical: true,
      factSeq: 2,
    });

    const redAgain = gateRaised(
      3,
      gateCheck({
        details: { findingSource: "regex", findings: [finding("fp-a")] },
      }),
    );
    expect(openConcerns([red, green, redAgain])).toHaveLength(1);
  });

  it("does not close on a green task-scoped checks record", () => {
    const red = gateRaised(
      1,
      gateCheck({
        details: { findingSource: "regex", findings: [finding("fp-a")] },
      }),
    );
    const taskGreen = rec(2, {
      slug: "alpha",
      step: "checks",
      actor: "script",
      alias: undefined,
      model: undefined,
      checks: [gateCheck({ ok: true, summary: "pass" })],
    });
    expect(openConcerns([red, taskGreen])).toHaveLength(1);
  });
});

describe("legacy HEAD-written store", () => {
  it("does not resurface concerns disposed under legacy ids", () => {
    const legacyId = legacyRecordedConcernId({
      kind: "risk",
      text: TEXT,
      evidence: "src/retry.ts:10",
    });
    const raise = raised(1, "alpha");
    const legacyFold = task("owner", { concerns: [legacyId] });
    // Fold into an open task under the legacy id.
    expect(openConcerns([raise], [legacyFold])).toEqual([]);
    // Fold under the legacy id, owner merged in the records.
    const merged = [
      raise,
      script(2, { slug: "owner", step: "merge", ok: true }),
    ];
    expect(openConcerns(merged, [legacyFold])).toEqual([]);
    // PM stale-close hold naming the legacy id.
    expect(
      openConcerns([raise], [], [{ steer: legacyId, closed: "fixed on head" }]),
    ).toEqual([]);
    // Checker resolve naming the legacy id.
    const legacyResolved = rec(2, {
      slug: undefined,
      step: PLAN_CHECK_STEP,
      outcome: outcome({
        planCheck: {
          verdict: "architect",
          evidence: [],
          followUps: [],
          concerns: [
            { id: legacyId, action: "resolve", reason: "checked on head" },
          ],
        },
      }),
    });
    expect(openConcerns([raise, legacyResolved])).toEqual([]);
    // Review dismissal whose mark carried no evidence, against an evidenced raise.
    const dismissed = [raise, reviewDismiss(2, "alpha")];
    expect(openConcerns(dismissed)).toEqual([]);
  });

  it("does not resurface a debt closed by ingest id under the legacy store", () => {
    const debtRaise = rec(1, {
      slug: "alpha",
      step: "implement",
      outcome: outcome({
        summary: "shipped",
        concerns: [
          {
            kind: "debt",
            calibration: "architect",
            text: "the shim hides the retry clock",
            evidence: "src/shim.ts",
            id: "00001#1",
          },
        ],
      }),
    });
    const closed = rec(2, {
      slug: undefined,
      step: "architect",
      outcome: outcome({
        summary: "closed the debt",
        debtClosed: [{ id: "00001#1", reason: "shim removed" }],
      }),
    });
    expect(openDebts([debtRaise])).toHaveLength(1);
    expect(openDebts([debtRaise, closed])).toEqual([]);
    expect(undisposedConcerns([debtRaise, closed])).toEqual([]);
  });
});

describe("scale fixture open set", () => {
  let base: ScaleFixture;
  let doubled: ScaleFixture;

  beforeAll(async () => {
    base = await buildScaleFixture();
    doubled = await buildScaleFixture({ doubleHistory: true });
  }, 120_000);

  afterAll(() => {
    base?.cleanup();
    doubled?.cleanup();
  }, 120_000);

  function openIds(fixture: ScaleFixture): string[] {
    const forwarded = forwardedConcerns(fixture.records, {
      tasks: fixture.tasks,
      holds: fixture.holds,
    }).map((c) => c.id);
    const debts = openDebts(
      fixture.records,
      fixture.planText,
      fixture.tasks,
    ).map((d) => d.text);
    return [...forwarded, ...debts.map((text) => `debt:${text}`)].sort();
  }

  it("equals the undisposed distinct concerns on the scale fixture", () => {
    const undisposed = undisposedConcerns(base.records, base.tasks, base.holds);
    const expected = [
      ...forwardedConcerns(base.records, {
        tasks: base.tasks,
        holds: base.holds,
      })
        .filter((c) => c.kind !== "debt")
        .map((c) => c.id),
      ...openDebts(base.records, base.planText, base.tasks).map(
        (d) => `debt:${d.text}`,
      ),
    ].sort();
    const actual = undisposed
      .map((c) => (c.kind === "debt" ? `debt:${c.text}` : c.id))
      .sort();
    expect(actual).toEqual(expected);
    expect(new Set(actual).size).toBe(actual.length);
  }, 120_000);

  it("still holds after doubling closed history", () => {
    expect(openIds(doubled)).toEqual(openIds(base));
    const undisposedBase = undisposedConcerns(
      base.records,
      base.tasks,
      base.holds,
    ).map((c) => c.id);
    const undisposedDoubled = undisposedConcerns(
      doubled.records,
      doubled.tasks,
      doubled.holds,
    ).map((c) => c.id);
    expect([...undisposedDoubled].sort()).toEqual([...undisposedBase].sort());
    expect(base.counts.undisposedConcerns).toBeGreaterThan(0);
    expect(doubled.counts.closedHistoryConcerns).toBeGreaterThan(
      base.counts.closedHistoryConcerns,
    );
  }, 120_000);
});
