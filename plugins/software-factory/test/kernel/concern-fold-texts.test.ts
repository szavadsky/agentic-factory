import { describe, expect, it } from "bun:test";
import type { CheckResult, Finding } from "../../src/core/checks/types.js";
import {
  legacyRecordedConcernId,
  recordedConcernId,
} from "../../src/core/concerns.js";
import {
  heldByConcern,
  openConcernIds,
  openConcerns,
  readyAging,
} from "../../src/kernel/context-pack.js";
import { forwardedPreviewLine } from "../../src/kernel/context-pack/bounds.js";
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
import { authorConcerns } from "../../src/kernel/flow-context-history.js";
import { promptVars } from "../../src/kernel/flow-context-vars.js";
import { builtinPrompts } from "../../src/kernel/prompts.js";
import type {
  FlowDefinition,
  KernelRuntime,
  StepRecord,
} from "../../src/kernel/types.js";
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
    details: { findingSource: "regex", findings },
  };
}

function raised(patch: Record<string, unknown> = {}): StepRecord {
  return rec(1, {
    slug: "alpha",
    step: "implement",
    outcome: outcome({
      ending: { ending: "integrate" },
      summary: "alpha shipped",
      concerns: [
        {
          kind: "risk",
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
        findingSource: "regex",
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
        outcome: outcome({
          ending: { ending: "integrate" },
          summary: "alpha shipped",
          forward: [line],
        }),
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

  it("names legacy-id holds in ready aging", () => {
    const tasks = [task("alpha")];
    const records = [{ ...raised(), slug: "beta" }];
    for (const steer of [legacyId, `separate-${legacyId}`]) {
      expect(
        readyAging({
          tasks,
          state: derive(tasks, []),
          records,
          segment: 1,
          pendingSteers: [],
          holds: [hold(steer)],
        }),
      ).toEqual([{ slug: "alpha", causes: [`held by concern ${legacyId}`] }]);
    }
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

  it("renders legacy-id and ingest-id holds in the pack and plan-check lines", () => {
    const records = [raised()];
    const [concern] = openConcerns(records);
    for (const steer of [legacyId, `separate-${legacyId}`]) {
      const held = heldByConcern([concern!], [hold(steer) as never]);
      expect(
        forwardedPreviewLine(
          concern!,
          held.get(concern!.id) ?? [],
          "/goal/data.json",
        ),
      ).toContain("· holds alpha");
      expect(
        openConcernLines(records, [task("alpha")], [hold(steer)]),
      ).toContain("· holds alpha");
    }

    const ingestRecords = [raised({ id: "ingest:xyz" })];
    const [ingestConcern] = openConcerns(ingestRecords);
    const held = heldByConcern([ingestConcern!], [hold("ingest:xyz") as never]);
    expect(
      forwardedPreviewLine(
        ingestConcern!,
        held.get(ingestConcern!.id) ?? [],
        "/goal/data.json",
      ),
    ).toContain("· holds alpha");
  });

  it("does not block for a disposed concern's legacy hold", () => {
    const dismissed = rec(2, {
      slug: "beta",
      step: "review",
      outcome: outcome({
        ending: { ending: "integrate" },
        summary: "reviewed",
        verdict: "approve",
        concerns: [
          {
            kind: "risk",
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

const AUTHOR_FLOW = {
  steps: [
    { id: "implement", prompt: "implementer", alias: "implementer" },
    { id: "review", prompt: "reviewer", alias: "reviewer", review: true },
  ],
} as unknown as FlowDefinition;

const CLOSED_TEXT = "slow gate e2e is red";
const REOPEN_TEXT = "the cache writes before the lock is held";
const OPEN_TEXT = "the retry window drops head names on timeout";
const DISMISSED_TEXT = "the probe ignores its timeout";
const OWNED_TEXT = "the drain path leaks a retry slot";
const FOREIGN_TEXT = "another task owns the queue";
const HANDED_TEXT = "the retry policy belongs to the boundary task";

function risk(
  text: string,
  evidence: string,
  patch: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    kind: "risk",
    text,
    evidence,
    ...patch,
  };
}

describe("author concern handoff", () => {
  const ids = {
    closed: gateConcernIdentity("e2e", "fp-a"),
    reopen: recordedConcernId({ kind: "risk", text: REOPEN_TEXT }),
    owned: recordedConcernId({ kind: "risk", text: OWNED_TEXT }),
    foreign: recordedConcernId({ kind: "risk", text: FOREIGN_TEXT }),
    handed: recordedConcernId({ kind: "risk", text: HANDED_TEXT }),
  };
  const alpha = task("alpha", { concerns: [ids.owned] });
  const beta = task("beta", { concerns: [ids.foreign] });

  function mixedRecords(): StepRecord[] {
    return [
      rec(1, {
        slug: "alpha",
        step: "implement",
        round: 1,
        revision: 0,
        checks: [gateCheck("fp-a")],
        outcome: outcome({
          ending: { ending: "integrate" },
          summary: "alpha r1",
          concerns: [
            risk(CLOSED_TEXT, "e2e"),
            risk(REOPEN_TEXT, "cache.ts:10"),
            risk(OPEN_TEXT, "retry.ts:10"),
            risk(DISMISSED_TEXT, "probe.ts:2"),
            risk(OWNED_TEXT, "drain.ts:4"),
            risk(FOREIGN_TEXT, "queue.ts:5"),
            risk(HANDED_TEXT, "policy.ts:6"),
          ],
        }),
      }),
      rec(2, {
        slug: undefined,
        step: "plancheck",
        outcome: outcome({
          summary: "resolved and handed off",
          planCheck: {
            verdict: "architect",
            evidence: [],
            followUps: [],
            concerns: [
              { id: ids.closed, action: "resolve", reason: "fixed" },
              { id: ids.reopen, action: "resolve", reason: "fixed" },
              {
                id: ids.handed,
                action: "task",
                slug: "beta",
                reason: "boundary",
              },
            ],
          },
        }),
      }),
      rec(3, {
        slug: "alpha",
        step: "review",
        round: 1,
        outcome: outcome({
          ending: { ending: "integrate" },
          summary: "approve",
          verdict: "approve",
          concerns: [
            risk(DISMISSED_TEXT, "probe.ts:2", { dismiss: "immaterial" }),
          ],
        }),
      }),
      rec(4, {
        slug: "alpha",
        step: "implement",
        round: 2,
        revision: 1,
        outcome: outcome({
          ending: { ending: "integrate" },
          summary: "alpha r2",
          concerns: [risk(REOPEN_TEXT, "cache.ts:99")],
        }),
      }),
    ];
  }

  it("presents only live concerns, with new-evidence re-raises and exact text and owner", () => {
    const records = mixedRecords();
    const text = authorConcerns(records, "alpha", AUTHOR_FLOW, [alpha, beta]);
    expect(text).toBe(
      [
        `- [risk] ${REOPEN_TEXT} (cache.ts:99) — implement r2`,
        `- [risk] ${OPEN_TEXT} (retry.ts:10) — implement r1`,
        `- [risk] ${OWNED_TEXT} (drain.ts:4) — implement r1`,
      ].join("\n"),
    );
    expect(text).not.toContain(CLOSED_TEXT);
    expect(text).not.toContain(DISMISSED_TEXT);
    expect(text).not.toContain(FOREIGN_TEXT);
    expect(text).not.toContain(HANDED_TEXT);
    expect(text).not.toContain("cache.ts:10");
  });

  it("keeps an owned concern through the presented prior_concerns var without a task scan", () => {
    const record = rec(1, {
      slug: "alpha",
      step: "implement",
      round: 1,
      outcome: outcome({
        ending: { ending: "integrate" },
        summary: "alpha",
        concerns: [risk(OWNED_TEXT, "drain.ts:4")],
      }),
    });
    const runtime = {
      prompts: builtinPrompts(),
      store: {
        goalDir: "/nowhere",
        pathOf: () => "/nowhere/class.yaml",
        tasks: { path: (slug: string) => `/tasks/${slug}.md` },
        records: { checksLog: () => "/logs/checks" },
      },
      configs: { repo: { setup: [], gates: [] }, process: { taskTypes: {} } },
    } as unknown as KernelRuntime;
    const vars = promptVars(runtime, alpha, "/wt", [record], 2, AUTHOR_FLOW);
    expect(vars.prior_concerns).toBe(
      `- [risk] ${OWNED_TEXT} (drain.ts:4) — implement r1`,
    );
  });
});
