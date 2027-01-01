import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  emptyUsage,
  fakeTurnIdentity,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { runDispatch } from "../../src/kernel/dispatch.js";
import { cause, deriveState, task } from "./helpers.js";
import { runDispatchScenario } from "./scenario-helpers.js";
import { outcome } from "./test-env.js";

describe("iteration subscription-use limit", () => {
  it("drains new work at the per-iteration limit, lets started work finish, and starts the next iteration clean", async () => {
    await runDispatchScenario({
      repo: {
        limits: { iterationSubscriptionUse: 1 },
        subscriptions: { implementer: "pool" },
      },
      tasks: [task("a", { scope: ["a.txt"] }), task("b", { scope: ["b.txt"] })],
      iteration: 2,
      script: (harness) => {
        for (let i = 0; i < 6; i += 1) {
          harness.script((req, ctx) => {
            const slug = path.basename(req.cwd!);
            if (fakeTurnIdentity(req).step === "review") {
              ctx.writeOutcome(
                outcome({
                  ending: { ending: "integrate" },
                  summary: `${slug} review`,
                  verdict: "approve",
                  changeSummary: `add ${slug}.txt`,
                }),
              );
            } else {
              fs.writeFileSync(
                path.join(req.cwd!, `${slug}.txt`),
                `${slug}\n`,
                "utf8",
              );
              ctx.writeOutcome(
                outcome({
                  ending: { ending: "integrate" },
                  summary: `${slug} implemented`,
                  changeSummary: `add ${slug}.txt`,
                }),
              );
            }
            return fakeTurnResult(req, { usage: emptyUsage() });
          });
        }
      },
      prime: async (runtime) => {
        // An earlier iteration used the same subscription pool; the new one starts clean.
        await runtime.store.appendRecord(
          {
            iteration: 1,
            step: "pm",
            round: 1,
            actor: "agent",
            alias: "implementer",
            model: { id: "fake-implementer" },
          },
          {
            stop: { kind: "done" },
            usage: emptyUsage(),
            outcome: outcome({ summary: "previous iteration" }),
          },
        );
      },
      assert: async ({ dispatch, harness, runtime, state, records }) => {
        expect(dispatch.reason).toBe("drained");
        expect(dispatch.cause).toEqual(
          cause("budget: iteration subscription-use limit 1 reached (used 1)"),
        );
        expect(harness.calls.length).toBe(3);
        expect(state.tasks.a!.status).toBe("merged");
        expect(state.tasks.b!.status).toBe("ready");
        expect(records.filter((r) => r.slug === "b")).toEqual([]);

        // The next iteration counts from zero: b starts and finishes under the same limit.
        const next = await runDispatch(runtime, { iteration: 3 });
        expect(next.reason).toBe("drained");
        expect(next.cause).toEqual(
          cause("budget: iteration subscription-use limit 1 reached (used 1)"),
        );
        expect(harness.calls.length).toBe(6);
        const finalState = await deriveState(runtime);
        expect(finalState.tasks.b!.status).toBe("merged");
      },
    });
  });
});
