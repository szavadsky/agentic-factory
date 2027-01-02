import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import { removeTreeSync } from "../../src/core/fs-retry.js";
import {
  type FakeTurnHandler,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { derive } from "../../src/kernel/derive.js";
import { openRejectedPmItems } from "../../src/kernel/pm/item-reject.js";
import { PM_ITEM_DECISION_STEP } from "../../src/kernel/pm/item-reject-decide.js";
import { runPm } from "../../src/kernel/pm.js";
import { simpleTask } from "./e2e-helpers.js";
import { promptWithFolder } from "./launch-folder-helpers.js";
import {
  pmLadderSetup,
  pmWriteTaskText,
  runIterPm,
} from "./pm-reconciliation-helpers.js";
import { whenTurn } from "./s2-helpers.js";
import { outcome } from "./test-env.js";

const BASE_PLAN = "# Plan\n\n- alpha — Create alpha.\n  - order: at once.\n";

describe("PM item decisions for a decided missing required bullet", () => {
  it("re-sends a tech-lead-decided missing bullet to the tech lead when the next derive turn writes no task file", async () => {
    const { root, runtime, fake, planPath } = await pmLadderSetup([]);
    try {
      runtime.configs.run.aliases["tech-lead"] = {
        harness: "fake",
        model: "fake-check",
      };
      runtime.configs.run.onInfra = "stop";
      fs.writeFileSync(planPath, BASE_PLAN, "utf8");

      let pmCalls = 0;
      let techLeadCalls = 0;
      const techLeadPrompts: string[] = [];
      const pmPrompts: string[] = [];
      const techLeadTurn: FakeTurnHandler = (req, ctx) => {
        techLeadCalls += 1;
        techLeadPrompts.push(promptWithFolder(req));
        ctx.writeOutcome(
          outcome({
            summary: "beta still needs the architect",
            planCheck: {
              verdict: "architect",
              evidence: [
                {
                  item: "beta",
                  status: "missing",
                  evidence: "beta file not yet written",
                },
              ],
              followUps: [],
              concerns: [],
            },
          }),
        );
        return fakeTurnResult(req);
      };
      fake.script(techLeadTurn, { when: whenTurn({ step: "techlead" }) });
      fake.script(techLeadTurn, { when: whenTurn({ step: "techlead" }) });
      fake.script(
        (req, ctx) => {
          pmCalls += 1;
          pmPrompts.push(promptWithFolder(req));
          if (pmCalls === 1) {
            pmWriteTaskText(runtime, simpleTask("alpha", "alpha.txt"));
            ctx.writeOutcome(outcome({ summary: "derived alpha" }));
          } else if (pmCalls === 2) {
            pmWriteTaskText(runtime, simpleTask("s1", "s1.txt"));
            ctx.writeOutcome(outcome({ summary: "derived s1" }));
          } else if (pmCalls === 3) {
            ctx.writeOutcome(outcome({ summary: "cannot write beta yet" }));
          } else {
            ctx.writeOutcome(
              outcome({ summary: "still cannot formalize beta" }),
            );
          }
          return fakeTurnResult(req);
        },
        { fallback: true },
      );

      expect(
        (
          await runPm(runtime, {
            iteration: 1,
            state: derive([], []),
            cwd: root,
          })
        ).status,
      ).toBe("done");
      expect(pmCalls).toBe(1);

      fs.writeFileSync(
        planPath,
        `${BASE_PLAN}- s1 — Create s1.\n  - order: at once.\n- beta — Create beta.\n  - order: at once.\n`,
        "utf8",
      );
      const iter2 = await runIterPm(runtime, 2, root);
      expect(iter2.status).toBe("done");
      expect(pmCalls).toBe(3);
      expect(techLeadCalls).toBe(1);
      expect(pmPrompts[2]).toContain("beta");
      expect(pmPrompts[2]).toContain("has no file persisted");

      const iter3 = await runIterPm(runtime, 3, root);
      expect(iter3.status).toBe("done");
      expect(pmCalls).toBe(4);
      expect(techLeadCalls).toBe(2);
      expect(techLeadPrompts[1]).toContain("beta");
      expect(techLeadPrompts[1]).toContain("has no file persisted");
      expect(techLeadPrompts[1]).toContain("still cannot formalize beta");

      const records = await runtime.store.listRecords();
      const decisions = records.filter(
        (record) => record.step === PM_ITEM_DECISION_STEP,
      );
      const latest = decisions[decisions.length - 1];
      expect(
        latest?.pmItems?.some(
          (item) =>
            item.slug === "beta" &&
            item.status === "decided" &&
            item.pmAnswer === "still cannot formalize beta",
        ),
      ).toBe(true);
      expect(openRejectedPmItems(records)).toEqual([]);
    } finally {
      removeTreeSync(root);
    }
  });
});
