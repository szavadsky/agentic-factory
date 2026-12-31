import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { fakeTurnResult } from "../../src/harness/fake/index.js";
import { spikeReportPath } from "../../src/kernel/spike-report-ref.js";
import { task } from "./helpers.js";
import { runDispatchScenario } from "./scenario-helpers.js";
import { outcome } from "./test-env.js";

describe("spikes", () => {
  it("finishes a spike without merging and keeps its branch", async () => {
    await runDispatchScenario({
      tasks: [
        task("probe", { kind: "spike", flow: "spike", scope: ["finding.md"] }),
      ],
      script: (harness) => {
        harness.script((req, ctx) => {
          fs.writeFileSync(
            path.join(req.cwd!, "finding.md"),
            "# Finding\n\nUse the cache.\n",
            "utf8",
          );
          fs.mkdirSync(path.join(req.cwd!, ".factory/spikes"), {
            recursive: true,
          });
          fs.writeFileSync(
            path.join(req.cwd!, spikeReportPath("probe")),
            "# Finding\n\nUse the cache.\n",
            "utf8",
          );
          ctx.writeOutcome(
            outcome({
              ending: { ending: "integrate" },
              summary: "finding written",
            }),
          );
          return fakeTurnResult(req);
        });
        harness.script((req, ctx) => {
          ctx.writeOutcome(
            outcome({
              ending: { ending: "integrate" },
              summary: "finding is sound",
              verdict: "approve",
            }),
          );
          return fakeTurnResult(req);
        });
      },
      assert: ({ dispatch, records, state, repo }) => {
        expect(dispatch.reason).toBe("boundary");
        expect(state.tasks.probe!.status).toBe("finished");
        expect(
          records.filter((r) => r.slug === "probe" && r.step === "merge")
            .length,
        ).toBe(0);
        expect(
          records.filter(
            (r) => r.slug === "probe" && r.step === "finish" && r.ok === true,
          ).length,
        ).toBe(1);
        expect(
          repo.git([
            "rev-parse",
            "--verify",
            "refs/heads/factory-task/demo/probe",
          ]).code,
        ).toBe(0);
        expect(
          repo.git(["show", "factory/demo:finding.md"], { allowFail: true })
            .code,
        ).not.toBe(0);
      },
    });
  });
});
