import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  type FakeHarness,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { task } from "./helpers.js";
import { whenTurn } from "./s2-helpers.js";
import { runDispatchScenario } from "./scenario-helpers.js";
import { outcome } from "./test-env.js";

/** The implement and review turns of two advisory tasks, one file each. */
function scriptTwoTasks(harness: FakeHarness): void {
  for (const slug of ["a", "b"]) {
    harness.script(
      (req, ctx) => {
        fs.writeFileSync(path.join(req.cwd!, `${slug}.txt`), "ok\n");
        ctx.writeOutcome(
          outcome({
            ending: { ending: "integrate" },
            summary: `added ${slug}`,
            changeSummary: `added ${slug}`,
          }),
        );
        return fakeTurnResult(req);
      },
      { when: whenTurn({ step: "implement", slug }) },
    );
    harness.script(
      (req, ctx) => {
        ctx.writeOutcome(
          outcome({
            ending: { ending: "integrate" },
            summary: "approved",
            verdict: "approve",
            changeSummary: `approved ${slug}`,
          }),
        );
        return fakeTurnResult(req);
      },
      { when: whenTurn({ step: "review", slug }) },
    );
  }
}

describe("advisory merge gates", () => {
  it.skipIf(process.platform === "win32")(
    "lands an advisory task whose merge gates run on a moved head",
    async () => {
      // The red gate is gating: only the task's advisory flag can let it land.
      await runDispatchScenario({
        repo: {
          gates: [{ id: "unit", command: "test -f fixed.txt" }],
          semaphores: [{ name: "overall", max: 2 }],
          limits: { overallSemaphore: "overall" },
        },
        tasks: [task("a", { advisory: true }), task("b", { advisory: true })],
        script: (harness) => scriptTwoTasks(harness),
        assert: ({ records }) => {
          const mergeChecks = records.filter(
            (candidate) => candidate.step === "merge-checks",
          );
          // One branch merges first and moves the head; the other's merge gates
          // then run on a tree its checks run never gated.
          expect(mergeChecks.length).toBeGreaterThan(0);
          for (const record of mergeChecks) {
            expect(record.ok).toBe(true);
            expect(
              record.checks?.find((check) => check.name === "unit"),
            ).toMatchObject({ ok: false, advisory: true });
          }
          for (const slug of ["a", "b"]) {
            expect(
              records
                .filter(
                  (candidate) =>
                    candidate.slug === slug && candidate.step === "merge",
                )
                .at(-1)?.ok,
            ).toBe(true);
          }
        },
      });
    },
  );
});
