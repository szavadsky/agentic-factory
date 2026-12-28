import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import {
  type FakeTurnHandler,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { derive } from "../../src/kernel/derive.js";
import { openRejectedPmItems } from "../../src/kernel/pm/item-reject.js";
import { PM_ITEM_DECISION_STEP } from "../../src/kernel/pm/item-reject-decide.js";
import { runPm } from "../../src/kernel/pm.js";
import { simpleTask } from "./e2e-helpers.js";
import {
  pmLadderSetup,
  pmWriteTaskText,
  taskFilePath,
} from "./pm-reconciliation-helpers.js";
import { whenTurn } from "./s2-helpers.js";
import { outcome } from "./test-env.js";

const BROKEN_UNPARSEABLE = [
  "---",
  "slug: broken",
  "title: Broken task",
  "extra_bad_key: 1",
  "---",
  "Body.",
  "",
].join("\n");

describe("PM item decisions after a checker-unavailable rejection", () => {
  it("re-offers the item and records the checker's decision after the next PM answer", async () => {
    const { root, runtime, fake } = await pmLadderSetup([]);
    try {
      runtime.configs.run.aliases["plan-checker"] = {
        harness: "fake",
        model: "fake-check",
      };
      runtime.configs.run.onInfra = "stop";
      let pmCalls = 0;
      let checkerCalls = 0;
      const checkerTurn: FakeTurnHandler = (req, ctx) => {
        checkerCalls += 1;
        if (checkerCalls === 1) {
          return fakeTurnResult(req, {
            stop: {
              kind: "infra",
              cause: "quota",
              details: "checker offline",
            },
          });
        }
        ctx.writeOutcome(
          outcome({
            summary: "broken still needs the architect",
            planCheck: {
              verdict: "architect",
              evidence: [
                {
                  item: "broken",
                  status: "unverifiable",
                  evidence: "no sound formalization exists",
                },
              ],
              followUps: [],
              concerns: [],
            },
          }),
        );
        return fakeTurnResult(req);
      };
      fake.script(checkerTurn, { when: whenTurn({ step: "plancheck" }) });
      fake.script(checkerTurn, { when: whenTurn({ step: "plancheck" }) });
      fake.script(
        (req, ctx) => {
          pmCalls += 1;
          if (pmCalls === 1) {
            pmWriteTaskText(runtime, simpleTask("t1", "t1.txt"));
            pmWriteTaskText(runtime, simpleTask("t2", "t2.txt"));
            pmWriteTaskText(runtime, simpleTask("t3", "t3.txt"));
            pmWriteTaskText(
              runtime,
              simpleTask("t4", "t4.txt", { deps: ["broken"] }),
            );
            fs.writeFileSync(
              taskFilePath(runtime, "broken"),
              BROKEN_UNPARSEABLE,
              "utf8",
            );
            ctx.writeOutcome(outcome({ summary: "filed tasks" }));
          } else if (pmCalls === 2) {
            ctx.writeOutcome(
              outcome({ summary: "cannot formalize broken yet" }),
            );
          } else {
            // Next PM turn answers without rewriting the reverted item.
            ctx.writeOutcome(
              outcome({ summary: "broken still cannot be formalized" }),
            );
          }
          return fakeTurnResult(req);
        },
        { fallback: true },
      );

      const first = await runPm(runtime, {
        iteration: 1,
        state: derive([], []),
        cwd: root,
      });
      expect(first.status).toBe("done");
      expect(checkerCalls).toBe(1);
      expect(
        openRejectedPmItems(await runtime.store.listRecords()).map(
          (item) => item.slug,
        ),
      ).toEqual(["broken"]);

      // Next PM turn is after the checker quota cooldown.
      runtime.exhaustedPools.clear();

      const state = derive(
        await runtime.store.listTasks(),
        await runtime.store.listRecords(),
      );
      const second = await runPm(runtime, {
        iteration: 2,
        state,
        cwd: root,
      });
      expect(second.status).toBe("architect");
      expect(checkerCalls).toBe(2);
      const records = await runtime.store.listRecords();
      expect(
        records.some(
          (record) =>
            record.step === PM_ITEM_DECISION_STEP &&
            record.pmItems?.some(
              (item) =>
                item.slug === "broken" &&
                item.status === "decided" &&
                item.pmAnswer === "broken still cannot be formalized",
            ),
        ),
      ).toBe(true);
      expect(openRejectedPmItems(records)).toEqual([]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
