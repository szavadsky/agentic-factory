import { describe, expect, it } from "bun:test";
import type { CheckResult, Finding } from "../../src/core/checks/types.js";
import {
  legacyRecordedConcernId,
  recordedConcernId,
} from "../../src/core/concerns.js";
import {
  openConcernIds,
  openConcerns,
  readyAging,
} from "../../src/kernel/context-pack.js";
import { appendForwarded } from "../../src/kernel/context-pack/append.js";
import { activeHolds } from "../../src/kernel/dispatch-holds.js";
import { openConcernLines } from "../../src/kernel/plan-check-concerns.js";
import { derive } from "../../src/kernel/derive.js";
import {
  forwardConcernId,
  gateConcernIdentity,
  legacyForwardConcernId,
} from "../../src/kernel/concern-identities.js";
import {
  concernTexts,
  foldBriefFindings,
  FOLD_VALIDITY_ASK,
} from "../../src/kernel/pm/concern-fold.js";
import type { StepRecord } from "../../src/kernel/types.js";
import { rec, task } from "./helpers.js";
import { outcome } from "./test-env.js";

const TEXT = "the retry window drops head names";

function gateRaised(check: CheckResult): StepRecord {
  return rec(1, {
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

function gateCheck(fingerprint: string): CheckResult {
  const findings: Finding[] = [
    {
      check: "e2e",
      tool: "regex",
      file: "a.test.ts",
      severity: "error",
      message: `failure ${fingerprint}`,
      fingerprint,
    },
  ];
  return {
    name: "e2e",
    ok: false,
    summary: "1 failed",
    output: "",
    fingerprint: "fp-sum",
    details: { findings },
  };
}

function raised(patch: Record<string, unknown> = {}): StepRecord {
  return rec(1, {
    slug: "alpha",
    step: "implement",
    outcome: outcome({
      summary: "alpha shipped",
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

describe("fold brief texts", () => {
  const gateKey = gateConcernIdentity("e2e", "fp-a");
  const gateRecords = () => [gateRaised(gateCheck("fp-a"))];

  it("resolves a gate concern by gate + test identity", () => {
    expect(openConcerns(gateRecords())[0]?.id).toBe(gateKey);
    expect(concernTexts(gateRecords(), new Set([gateKey])).get(gateKey)).toBe(
      "slow gate e2e is red",
    );
    expect(
      concernTexts(gateRecords(), new Set([gateConcernIdentity("e2e", "fp-b")]))
        .size,
    ).toBe(0);
  });

  it("resolves an evidenced concern by legacy id and by ingest id", () => {
    const legacyId = legacyRecordedConcernId({
      kind: "risk",
      text: TEXT,
      evidence: "src/retry.ts:10",
    });
    const ingestId = recordedConcernId({ kind: "risk", text: TEXT });
    expect(openConcerns([raised()])[0]?.id).toBe(ingestId);
    expect(concernTexts([raised()], new Set([legacyId])).get(legacyId)).toBe(
      TEXT,
    );
    expect(
      concernTexts([raised({ id: "ingest:abc" })], new Set(["ingest:abc"])).get(
        "ingest:abc",
      ),
    ).toBe(TEXT);
    expect(concernTexts([raised()], new Set(["nope"])).size).toBe(0);
  });

  it("fires when a brief omits the gate text and passes when it carries text + validity ask", () => {
    const texts = concernTexts(gateRecords(), new Set([gateKey]));
    expect(texts.get(gateKey)).toBe("slow gate e2e is red");
    expect(
      foldBriefFindings("alpha", "an unrelated brief", [gateKey], texts).length,
    ).toBeGreaterThan(0);
    expect(
      foldBriefFindings(
        "alpha",
        `slow gate e2e is red\n\n${FOLD_VALIDITY_ASK}`,
        [gateKey],
        texts,
      ),
    ).toEqual([]);
  });

  it("resolves a gate concern by recorded and legacy ids, each fingerprint, and the script fallback", () => {
    const recorded = recordedConcernId({
      kind: "risk",
      text: "slow gate e2e is red",
    });
    const legacy = legacyRecordedConcernId({
      kind: "risk",
      text: "slow gate e2e is red",
      evidence: "e2e",
    });
    const gateTexts = concernTexts(gateRecords(), new Set([recorded, legacy]));
    expect(gateTexts.get(recorded)).toBe("slow gate e2e is red");
    expect(gateTexts.get(legacy)).toBe("slow gate e2e is red");

    const findingsOf = (check: CheckResult): Finding[] =>
      (check.details as { findings?: Finding[] } | undefined)?.findings ?? [];
    const multi: CheckResult = {
      ...gateCheck("fp-a"),
      details: {
        findings: [
          ...findingsOf(gateCheck("fp-a")),
          ...findingsOf(gateCheck("fp-b")),
        ],
      },
    };
    const second = gateConcernIdentity("e2e", "fp-b");
    expect(
      concernTexts([gateRaised(multi)], new Set([gateKey, second])).get(second),
    ).toBe("slow gate e2e is red");

    const scriptKey = gateConcernIdentity("e2e", "e2e");
    const noIdentities: CheckResult = { ...gateCheck("fp-a"), details: {} };
    expect(
      concernTexts([gateRaised(noIdentities)], new Set([scriptKey])).get(
        scriptKey,
      ),
    ).toBe("slow gate e2e is red");
  });

  it("resolves a forward line by its forward and legacy-forward ids", () => {
    const line = "watch the retry window";
    const records = [
      rec(1, {
        slug: "alpha",
        step: "implement",
        outcome: outcome({ summary: "alpha shipped", forward: [line] }),
      }),
    ];
    const forward = forwardConcernId(line);
    const legacyForward = legacyForwardConcernId(line);
    const texts = concernTexts(records, new Set([forward, legacyForward]));
    expect(texts.get(forward)).toBe(line);
    expect(texts.get(legacyForward)).toBe(line);
  });

  it("keeps unknown keys skipped", () => {
    const key = "concern:mystery";
    expect(concernTexts([], new Set([key])).size).toBe(0);
    expect(
      foldBriefFindings("alpha", "a brief", [key], new Map<string, string>()),
    ).toEqual([]);
  });
});

describe("legacy hold blocking", () => {
  const legacyId = legacyRecordedConcernId({
    kind: "risk",
    text: TEXT,
    evidence: "src/retry.ts:10",
  });
  const hold = (steer: string) => ({
    steer,
    slugs: ["alpha"],
    goal: false,
  });

  it("alias-closes the open ids and blocks dispatch for a legacy-id hold", () => {
    const records = [raised()];
    const [concern] = openConcerns(records);
    const open = openConcernIds(records);
    expect(open.has(concern!.id)).toBe(true);
    expect(open.has(legacyId)).toBe(true);
    expect(
      activeHolds([hold(legacyId)], new Set(), open).slugs.get("alpha"),
    ).toBe(`concern ${legacyId}`);
    expect(
      activeHolds([hold(`separate-${legacyId}`)], new Set(), open).slugs.get(
        "alpha",
      ),
    ).toBe(`concern ${legacyId}`);
  });

  it("names a legacy-id hold in ready aging", () => {
    const tasks = [task("alpha")];
    const records = [{ ...raised(), slug: "beta" }];
    expect(
      readyAging({
        tasks,
        state: derive(tasks, []),
        records,
        segment: 1,
        pendingSteers: [],
        holds: [hold(legacyId)],
      }),
    ).toEqual([{ slug: "alpha", causes: [`held by concern ${legacyId}`] }]);
  });

  it("blocks dispatch for an ingest-id hold and a gate recorded-id hold", () => {
    const ingestRecords = [raised({ id: "ingest:xyz" })];
    const ingestOpen = openConcernIds(ingestRecords);
    expect(ingestOpen.has("ingest:xyz")).toBe(true);
    expect(
      activeHolds([hold("ingest:xyz")], new Set(), ingestOpen).slugs.get(
        "alpha",
      ),
    ).toBe("concern ingest:xyz");

    const gateRecords = [gateRaised(gateCheck("fp-a"))];
    const recorded = recordedConcernId({
      kind: "risk",
      text: "slow gate e2e is red",
    });
    const gateOpen = openConcernIds(gateRecords);
    expect(gateOpen.has(recorded)).toBe(true);
    expect(
      activeHolds([hold(recorded)], new Set(), gateOpen).slugs.get("alpha"),
    ).toBe(`concern ${recorded}`);
  });

  it("names a separate-<legacy> hold in ready aging", () => {
    const tasks = [task("alpha")];
    const records = [{ ...raised(), slug: "beta" }];
    expect(
      readyAging({
        tasks,
        state: derive(tasks, []),
        records,
        segment: 1,
        pendingSteers: [],
        holds: [hold(`separate-${legacyId}`)],
      }),
    ).toEqual([{ slug: "alpha", causes: [`held by concern ${legacyId}`] }]);
  });

  it("renders a legacy-id hold's slugs in the pack and plan-check lines", () => {
    const records = [raised()];
    const [concern] = openConcerns(records);
    const packLines: string[] = [];
    appendForwarded(packLines, {
      forwarded: [concern!],
      holds: [hold(legacyId)],
    } as never);
    expect(packLines.join("\n")).toContain("· holds alpha");
    expect(
      openConcernLines(records, [task("alpha")], [hold(legacyId)]),
    ).toContain("· holds alpha");
  });

  it("renders separate-<legacy> and ingest-id holds in the pack and plan-check lines", () => {
    const records = [raised()];
    const [concern] = openConcerns(records);
    const packLines: string[] = [];
    appendForwarded(packLines, {
      forwarded: [concern!],
      holds: [hold(`separate-${legacyId}`)],
    } as never);
    expect(packLines.join("\n")).toContain("· holds alpha");
    expect(
      openConcernLines(
        records,
        [task("alpha")],
        [hold(`separate-${legacyId}`)],
      ),
    ).toContain("· holds alpha");

    const ingestRecords = [raised({ id: "ingest:xyz" })];
    const [ingestConcern] = openConcerns(ingestRecords);
    const ingestLines: string[] = [];
    appendForwarded(ingestLines, {
      forwarded: [ingestConcern!],
      holds: [hold("ingest:xyz")],
    } as never);
    expect(ingestLines.join("\n")).toContain("· holds alpha");
  });

  it("does not block for a disposed concern's legacy hold", () => {
    const dismissed = rec(2, {
      slug: "beta",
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
          },
        ],
      }),
    });
    const records = [raised(), dismissed];
    expect(openConcerns(records)).toEqual([]);
    expect(
      activeHolds([hold(legacyId)], new Set(), openConcernIds(records)).slugs
        .size,
    ).toBe(0);
  });
});
