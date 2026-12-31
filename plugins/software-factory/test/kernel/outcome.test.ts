import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { removeTreeSync } from "../../src/core/fs-retry.js";
import {
  citableDebtIds,
  expectationForStep,
  fencedOutcome,
  flowStepOutcomeContract,
  KERNEL_TURN_STEPS,
  parseOutcome,
  parseOutcomeDetailed,
  readDeliveredOutcome,
} from "../../src/kernel/outcome.js";
import { outcomeExamples } from "../../src/kernel/outcome-example.js";
import {
  dropUnofferedDismissals,
  validateExpectation,
} from "../../src/kernel/outcome-expectation.js";
import { OUTCOME_SCHEMAS } from "../../src/kernel/outcome-schemas.js";
import { qaOutcomeSchema } from "../../src/kernel/qa.js";
import { outcomeSchema } from "../../src/kernel/types.js";
import { makeTmp } from "../helpers/tmp.js";

describe("outcome delivery", () => {
  registerOutcomeDeliveryPart1();
  registerOutcomeDeliveryPart2();
  registerOutcomeDeliveryPart3();
  registerOutcomeDeliveryPart4();
  registerOutcomeDeliveryPart5();
  registerOutcomeDeliveryPart6();
  registerOutcomeDeliveryPart7();
  registerOutcomeDeliveryPart8();
  registerOutcomeDeliveryPart9();
});

function registerOutcomeDeliveryPart1(): void {
  it("replays a historic outcome without its retired intentStatus field", () => {
    const parsed = parseOutcome(
      "status: done\nsummary: planned\ndecision: continue\nintentStatus:\n  - slug: Ghost\n    status: works\n",
    );
    expect(parsed.summary).toBe("planned");
    expect(parsed).not.toHaveProperty("intentStatus");
  });

  it("parses YAML and JSON with zod defaults", () => {
    expect(parseOutcome("status: done\nsummary: landed\n").concerns).toEqual(
      [],
    );
    const json = parseOutcome(
      '{"status":"blocked","summary":"missing key","forward":["ask owner"]}',
    );
    expect(json.status).toBe("blocked");
    expect(json.forward).toEqual(["ask owner"]);
  });

  it("drops unknown top-level and nested keys with a note, keeping known-field errors loud", () => {
    const parsed = parseOutcomeDetailed(
      [
        "ending:",
        "  ending: integrate",
        "  extraEnding: 1",
        "summary: landed",
        "extraTop: null",
        "cicdConcern:",
        "  kind: failing",
        "  summary: red",
        "  extraCicd: 2",
      ].join("\n"),
      OUTCOME_SCHEMAS.implement,
    );
    expect(parsed.outcome).not.toHaveProperty("extraTop");
    expect(parsed.outcome.ending).not.toHaveProperty("extraEnding");
    expect(parsed.outcome.cicdConcern).not.toHaveProperty("extraCicd");
    expect(parsed.advisories).toEqual([
      "invocation schema: $.ending.extraEnding: unexpected field",
      "invocation schema: $.extraTop: unexpected field",
      "invocation schema: $.cicdConcern.extraCicd: unexpected field",
    ]);

    const routed = parseOutcomeDetailed(
      [
        "status: done",
        "summary: routed",
        "steerRoutes:",
        "  - steer: s1",
        "    route:",
        "      architect: auth",
        "      extraRoute: true",
      ].join("\n"),
      OUTCOME_SCHEMAS.pm,
    );
    expect(routed.advisories).toEqual([
      "invocation schema: $.steerRoutes[0].route.extraRoute: unexpected field",
    ]);

    expect(() =>
      parseOutcomeDetailed(
        "status: done\nsummary: x\nextra: 1\nconcerns:\n  - kind: nope\n    text: y\n",
        OUTCOME_SCHEMAS.general,
      ),
    ).toThrow(/concerns\.0\.kind/);
    expect(() =>
      parseOutcomeDetailed("summary: x\nextra: 1\n", OUTCOME_SCHEMAS.general),
    ).toThrow(/status/);

    const dir = makeTmp("factory-outcome-extra-");
    try {
      const file = path.join(dir, "outcome.yaml");
      const delivered = readDeliveredOutcome(
        file,
        "```yaml\nstatus: done\nsummary: fence\nextraFence: 1\n```",
        OUTCOME_SCHEMAS.general,
      );
      expect(delivered?.source).toBe("fenced");
      expect(delivered?.outcome).not.toHaveProperty("extraFence");
      expect(delivered?.advisories).toEqual([
        "invocation schema: $.extraFence: unexpected field",
      ]);
    } finally {
      removeTreeSync(dir);
    }
  });

  it("rejects an invalid outcome with field findings", () => {
    expect(() => parseOutcome("status: nope\nsummary: x\n")).toThrow(/status/);
  });

  it("parses a steer route that names one architect", () => {
    const routed = parseOutcome(
      [
        "status: done",
        "summary: routed the steer",
        "steerRoutes:",
        "  - steer: s1",
        "    route:",
        "      architect: auth",
      ].join("\n"),
    );
    expect(routed.steerRoutes).toEqual([
      { steer: "s1", route: { architect: "auth" } },
    ]);
    expect(() =>
      parseOutcome(
        [
          "status: done",
          "summary: routed the steer",
          "steerRoutes:",
          "  - steer: s1",
          "    route:",
          '      architect: ""',
        ].join("\n"),
      ),
    ).toThrow(/route/);
  });
}

function registerOutcomeDeliveryPart2(): void {
  it("reads the retired continue route as a replace, and refuses unknown actions", () => {
    const legacy = parseOutcome(
      [
        "status: done",
        "summary: continued the park",
        "stallRoutes:",
        "  - slug: alpha",
        "    action: continue",
        "    reason: retry with direction",
      ].join("\n"),
    );
    expect(legacy.stallRoutes).toEqual([
      { slug: "alpha", action: "replace", reason: "retry with direction" },
    ]);
    expect(() =>
      parseOutcome(
        [
          "status: done",
          "summary: routed the park",
          "stallRoutes:",
          "  - slug: alpha",
          "    action: redo",
          "    reason: unknown",
        ].join("\n"),
      ),
    ).toThrow(/action/);
  });

  it("prefers the prompt-named file over a fenced block", () => {
    const dir = makeTmp("factory-outcome-");
    const file = path.join(dir, "outcome.yaml");
    fs.writeFileSync(file, "status: done\nsummary: file\n");
    const delivered = readDeliveredOutcome(
      file,
      "```yaml\nstatus: done\nsummary: message\n```",
    );
    expect(delivered?.source).toBe("file");
    expect(delivered?.outcome.summary).toBe("file");
    removeTreeSync(dir);
  });
}

function registerOutcomeDeliveryPart3(): void {
  it("falls back to the last fenced block when the file is absent or malformed", () => {
    const dir = makeTmp("factory-outcome-");
    const file = path.join(dir, "outcome.yaml");
    const message = "done\n```yaml\nstatus: done\nsummary: fence\n```\n";
    expect(readDeliveredOutcome(file, message)?.source).toBe("fenced");
    fs.writeFileSync(file, "status: not-a-status\n");
    expect(readDeliveredOutcome(file, message)?.outcome.summary).toBe("fence");
    expect(fencedOutcome("no block")).toBeNull();
    removeTreeSync(dir);
  });

  it("enforces the per-step contract", () => {
    const done = parseOutcome("status: done\nsummary: x\n");
    expect(validateExpectation(done, "architect")).toHaveLength(1);
    const integrated = parseOutcome(
      "ending:\n  ending: integrate\nsummary: x\n",
    );
    expect(validateExpectation(integrated, "review")).toHaveLength(1);
    expect(
      validateExpectation(
        parseOutcome("status: failed\nsummary: x\n"),
        "review",
      ),
    ).toEqual([]);
  });
}

function registerOutcomeDeliveryPart4(): void {
  it("refuses changes on the last review call", () => {
    const changes = parseOutcome(
      "ending:\n  ending: integrate\nsummary: fixed\nverdict: changes\n",
    );
    expect(validateExpectation(changes, "review")).toEqual([]);
    expect(validateExpectation(changes, "review", { lastCall: false })).toEqual(
      [],
    );
    expect(validateExpectation(changes, "review", { lastCall: true })).toEqual([
      'verdict "changes" is not available on the last review call: approve with concerns, or reject',
    ]);
    expect(
      validateExpectation(
        parseOutcome("status: failed\nsummary: broke\nverdict: changes\n"),
        "review",
        { lastCall: true },
      ),
    ).toEqual([]);
  });
}

function dismissOutcomeYaml(extra = "", header = "status: done"): string {
  return [
    header,
    "summary: approved",
    extra,
    "concerns:",
    "  - kind: risk",
    "    text: retry window drops head names",
    "    dismiss: immaterial",
  ]
    .filter(Boolean)
    .join("\n");
}

function registerOutcomeDeliveryPart8(): void {
  it("keeps dismiss: immaterial for reviews and drops it, with a note, elsewhere", () => {
    const dismissed = parseOutcome(
      dismissOutcomeYaml("verdict: approve", "ending:\n  ending: integrate"),
    );
    expect(dropUnofferedDismissals(dismissed, "review")).toEqual([]);
    expect(dismissed.concerns[0]?.dismiss).toBe("immaterial");

    for (const expectation of ["any", "qa", "architect"] as const) {
      const header =
        expectation === "qa" ? "ending:\n  ending: integrate" : "status: done";
      const marked = parseOutcome(dismissOutcomeYaml("", header));
      expect(dropUnofferedDismissals(marked, expectation)).toEqual([
        "invocation schema: $.concerns[0].dismiss: unexpected field",
      ]);
      expect(marked.concerns[0]?.dismiss).toBeUndefined();
    }
    expect(() =>
      parseOutcome(
        "ending:\n  ending: integrate\nsummary: ok\nverdict: approve\nconcerns:\n  - kind: risk\n    text: x\n    dismiss: wrong\n",
      ),
    ).toThrow(/dismiss/);
  });
}

function registerOutcomeDeliveryPart5(): void {
  it("refuses a debtClosed id that no ingested concern has", () => {
    const records = [
      {
        seq: 1,
        iteration: 1,
        slug: "a",
        step: "review",
        round: 1,
        actor: "agent" as const,
        startedAt: new Date(0).toISOString(),
        outcome: {
          ending: { ending: "integrate" as const },
          summary: "approved with debt",
          concerns: [
            {
              kind: "debt" as const,
              text: "cache invalidation needs a follow-up task",
              id: "00001-i1-a-review-r1#1",
            },
          ],
          forward: [],
        },
      },
    ];
    const close = (id: string) =>
      parseOutcome(
        `status: done\nsummary: closed\ndecision: continue\ndebtClosed: [{id: ${JSON.stringify(id)}, reason: "shim removed"}]\n`,
      );

    expect(
      validateExpectation(close("00001-i1-a-review-r1#1"), "architect", {
        knownDebts: citableDebtIds(records, "00002-i1-b-review-r1"),
      }),
    ).toEqual([]);
    // The id names no ingested debt concern: the close would be a silent no-op.
    expect(
      validateExpectation(close("00001-i1-a-review-r1#9"), "architect", {
        knownDebts: citableDebtIds(records, "00002-i1-b-review-r1"),
      }),
    ).toEqual([
      "unknown debt id: 00001-i1-a-review-r1#9: no ingested debt concern has that id",
    ]);
    // The outcome's own record is in the tree once it is written, but its
    // concerns get their ids at ingest: a debt cannot be closed before it is
    // recorded, so the current record's ids stay unknown.
    expect(
      validateExpectation(close("00001-i1-a-review-r1#1"), "architect", {
        knownDebts: citableDebtIds(records, "00001-i1-a-review-r1"),
      }),
    ).toEqual([
      "unknown debt id: 00001-i1-a-review-r1#1: no ingested debt concern has that id",
    ]);
    // Without known ids the id cannot be resolved, so only the step contract runs.
    expect(validateExpectation(close("anything"), "architect")).toEqual([]);
  });
}

function registerOutcomeDeliveryPart6(): void {
  it("maps steps to expectations from the flow catalog and kernel turn steps", () => {
    const flows = {
      "implement-review": {
        steps: [
          { id: "implement", prompt: "implementer", alias: "implementer" },
          {
            id: "review",
            prompt: "reviewer",
            alias: "reviewer",
            review: true,
            changeRequests: 2,
          },
        ],
      },
    };
    expect(expectationForStep(undefined, flows)).toBe("any");
    expect(expectationForStep("implement", flows)).toBe("any");
    expect(expectationForStep("review", flows)).toBe("review");
    expect(expectationForStep("architect", flows)).toBe("architect");
    expect(expectationForStep("pm", flows)).toBe("any");
    expect(expectationForStep("digest", flows)).toBe("any");
    expect(expectationForStep("planreview", flows)).toBe("any");
    expect(expectationForStep("plancheck", flows)).toBe("any");
    expect(expectationForStep("steward", flows)).toBe("any");
    expect(expectationForStep("front", flows)).toBe("any");
    expect(KERNEL_TURN_STEPS.architect).toBe("architect");
    expect(KERNEL_TURN_STEPS.pm).toBe("any");
  });
}

function registerOutcomeDeliveryPart7(): void {
  it("fails loud on a step no flow configures", () => {
    expect(expectationForStep("infra", {}, ["branch", "infra", "scout"])).toBe(
      "any",
    );
    expect(() => expectationForStep("scout", {}, ["infra"])).toThrow(
      'step "scout" is not configured in the repo\'s flows',
    );
    expect(() => expectationForStep("reveiw", {})).toThrow(
      'step "reveiw" is not configured in the repo\'s flows',
    );
    expect(() => expectationForStep("merge-attempt", {})).toThrow(
      'step "merge-attempt" is not configured in the repo\'s flows',
    );
    expect(() => expectationForStep("debt", {})).toThrow(
      'step "debt" is not configured in the repo\'s flows',
    );
    expect(() => expectationForStep("constructor", {})).toThrow(
      'step "constructor" is not configured in the repo\'s flows',
    );
    expect(() => expectationForStep("toString", {})).toThrow(
      'step "toString" is not configured in the repo\'s flows',
    );
  });
}

function registerOutcomeDeliveryPart9(): void {
  it("requires findings on an adjudicator's changes verdict", () => {
    const changes = parseOutcome(
      "ending:\n  ending: integrate\nsummary: needs work\nverdict: changes\n",
    );
    // A plain review may send changes without structured findings.
    expect(validateExpectation(changes, "review")).toEqual([]);
    expect(
      validateExpectation(changes, "review", {
        requireFindingsForChanges: true,
      }),
    ).toEqual(["verdict changes needs at least one finding"]);
    const withFindings = parseOutcome(
      "ending:\n  ending: integrate\nsummary: needs work\nverdict: changes\nfindings: ['task.txt:1 needs v2']\n",
    );
    expect(
      validateExpectation(withFindings, "review", {
        requireFindingsForChanges: true,
      }),
    ).toEqual([]);
  });

  it("carries requireFindingsForChanges only on the adjudicator step contract", () => {
    const adjudicator = flowStepOutcomeContract(
      {
        id: "adjudicate",
        prompt: "adjudicator",
        alias: "reviewer",
        adjudicate: "all",
      },
      "development",
    );
    expect(adjudicator.requireFindingsForChanges).toBe(true);
    const review = flowStepOutcomeContract(
      { id: "review", prompt: "reviewer", alias: "reviewer", review: true },
      "development",
    );
    expect(review.requireFindingsForChanges).toBe(false);
  });
}

describe("outcome schema asks", () => {
  it("models both remarkables and concerns without a calibration mark in every level's example", () => {
    for (const [prompt, expectation] of [
      ["implementer", "any"],
      ["reviewer", "review"],
      ["qa", "qa"],
      ["architect", "architect"],
      ["pm", "any"],
    ] as const) {
      const schema = expectation === "qa" ? qaOutcomeSchema : outcomeSchema;
      const example = outcomeExamples(prompt, expectation, schema).primary;
      expect(example.version, prompt).toBe(2);
      expect(example.remarkables?.length, prompt).toBeGreaterThan(0);
      expect(example.concerns[0], prompt).not.toHaveProperty("calibration");
    }
  });
});
