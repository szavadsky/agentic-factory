import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { removeTreeSync } from "../../src/core/fs-retry.js";
import { derive } from "../../src/kernel/derive.js";
import {
  parseOutcome,
  parseOutcomeDetailed,
} from "../../src/kernel/outcome.js";
import { OUTCOME_SCHEMAS } from "../../src/kernel/outcome-schemas.js";
import { buildStatus } from "../../src/kernel/status.js";
import { createFolderStore } from "../../src/kernel/store.js";
import { architectLines } from "../../src/kernel/summary/tables.js";
import { writeIterationSummary } from "../../src/kernel/summary.js";
import {
  type ArchitectDecision,
  architectDecisionSchema,
  type Outcome,
} from "../../src/kernel/types.js";
import { makeTmp } from "../helpers/tmp.js";
import { rec, task } from "./helpers.js";

function twoDecisions(): ArchitectDecision[] {
  return [
    {
      decision: "layer the store behind a repository seam",
      options: ["direct file writes", "repository seam"],
      rationale: "a seam keeps crash recovery testable without disk fixtures",
    },
    {
      decision: "render dashboards from status.json only",
      options: ["read records live", "read status.json"],
      rationale: "one snapshot keeps the page deterministic and fast",
    },
  ];
}

function architectOutcome(patch: Partial<Outcome> = {}): Outcome {
  return {
    status: "done",
    summary: "designed the delivery",
    concerns: [],
    forward: [],
    decision: "continue",
    decisions: twoDecisions(),
    tradeoffs: ["extra prompt tokens for a fuller example"],
    ...patch,
  };
}

describe("architect outcome decisions", () => {
  it("accepts decisions and tradeoffs on architect and drops them on implement with a note", () => {
    const body = [
      "status: done",
      "summary: designed it",
      "decision: continue",
      "decisions:",
      "  - decision: layer the store",
      "    options: [direct writes, repository seam]",
      "    rationale: a seam keeps recovery testable",
      "tradeoffs:",
      "  - extra prompt tokens for a fuller example",
      "",
    ].join("\n");
    expect(() => parseOutcome(body, OUTCOME_SCHEMAS.architect)).not.toThrow();
    expect(
      architectDecisionSchema.parse({
        decision: "layer the store",
        options: ["direct writes"],
        rationale: "a seam keeps recovery testable",
      }).decision,
    ).toBe("layer the store");
    const dropped = parseOutcomeDetailed(
      `${body}changeSummary: x\n`
        .replace("status: done\n", "ending:\n  ending: integrate\n")
        .replace("decision: continue\n", ""),
      OUTCOME_SCHEMAS.implement,
    );
    expect(dropped.outcome).not.toHaveProperty("decisions");
    expect(dropped.outcome).not.toHaveProperty("tradeoffs");
    expect(dropped.advisories).toEqual([
      "invocation schema: $.decisions: unexpected field",
      "invocation schema: $.tradeoffs: unexpected field",
    ]);
  });

  it("renders two decisions with options and rationale in the iteration summary", async () => {
    const root = makeTmp("factory-arch-decisions-");
    const store = createFolderStore(path.join(root, "goal"), undefined, {});
    try {
      await store.ensureLayout();
      const tasks = [task("alpha")];
      const records = [
        rec(1, { step: "architect", outcome: architectOutcome() }),
      ];
      const state = derive(tasks, records);
      const rel = await writeIterationSummary(store, {
        iteration: 1,
        state,
        records,
      });
      const text = fs.readFileSync(path.join(store.goalDir, rel), "utf8");
      for (const entry of twoDecisions()) {
        expect(text).toContain(entry.decision);
        for (const option of entry.options) expect(text).toContain(option);
        expect(text).toContain(entry.rationale);
      }
      expect(text).toContain("extra prompt tokens for a fuller example");
    } finally {
      removeTreeSync(root);
    }
  });

  it("carries decisions with options and rationale in status beside delivery", () => {
    const records = [
      rec(1, { step: "architect", outcome: architectOutcome() }),
    ];
    const tasks = [task("alpha")];
    const status = buildStatus({
      goal: "demo",
      state: derive(tasks, records),
      tasks,
      records,
      delivery: [
        { slug: "Alpha", line: 3, satisfied: "`src/alpha.ts`", planned: [] },
      ],
      updatedAt: "2026-01-02T03:04:05.000Z",
    });
    const decisions = status.architect?.decisions ?? [];
    expect(decisions).toHaveLength(2);
    for (const entry of twoDecisions()) {
      expect(decisions).toContainEqual(entry);
    }
    expect(status.architect?.tradeoffs).toEqual([
      "extra prompt tokens for a fuller example",
    ]);
    expect(status.delivery?.[0]?.satisfied).toBe("`src/alpha.ts`");
  });

  it("renders per-slug satisfied rows with the decisions on a done outcome", async () => {
    const root = makeTmp("factory-arch-done-");
    const store = createFolderStore(path.join(root, "goal"), undefined, {});
    try {
      await store.ensureLayout();
      await store.writeFile(
        "delivery-status.md",
        [
          "# Delivery status",
          "",
          "- Alpha — satisfied: `src/alpha.ts`",
          "- Beta — satisfied: `src/beta.ts`",
        ].join("\n"),
      );
      const tasks = [task("alpha")];
      const records = [
        rec(1, {
          step: "architect",
          outcome: architectOutcome({ decision: "done" }),
        }),
      ];
      const state = derive(tasks, records);
      const rel = await writeIterationSummary(store, {
        iteration: 1,
        state,
        records,
        decision: "done",
      });
      const text = fs.readFileSync(path.join(store.goalDir, rel), "utf8");
      expect(text).toContain("layer the store behind a repository seam");
      expect(text).toContain("Alpha: `src/alpha.ts`");
      expect(text).toContain("Beta: `src/beta.ts`");
    } finally {
      removeTreeSync(root);
    }
  });

  it("carries the final decisions in the goal-done iteration summary", async () => {
    const root = makeTmp("factory-arch-final-");
    const store = createFolderStore(path.join(root, "goal"), undefined, {});
    try {
      await store.ensureLayout();
      const tasks = [task("alpha")];
      const first = rec(1, {
        iteration: 1,
        step: "architect",
        outcome: architectOutcome({ decision: "continue" }),
      });
      const records = [first, rec(2, { iteration: 2, step: "pm" })];
      const state = derive(tasks, records);
      const rel = await writeIterationSummary(store, {
        iteration: 2,
        state,
        records,
        decision: "done",
      });
      const text = fs.readFileSync(path.join(store.goalDir, rel), "utf8");
      expect(text).toContain("layer the store behind a repository seam");
      expect(text).toContain("render dashboards from status.json only");
    } finally {
      removeTreeSync(root);
    }
  });

  it("renders none placeholders without decisions and omits satisfied while continuing", () => {
    const lines = architectLines(
      rec(1, {
        step: "architect",
        outcome: architectOutcome({
          decisions: undefined,
          tradeoffs: undefined,
          decision: "continue",
        }),
      }),
      { helpful: 0, unhelpful: 0 },
      [{ slug: "Alpha", line: 3, satisfied: "`src/alpha.ts`", planned: [] }],
    ).join("\n");
    expect(lines).toContain("- decisions: none");
    expect(lines).toContain("- tradeoffs: none");
    expect(lines).not.toContain("Alpha: `src/alpha.ts`");
  });
});
