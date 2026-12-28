import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { fakeTurnResult } from "../../src/harness/fake/index.js";
import { repoConfigSchema } from "../../src/kernel/config.js";
import { promptVars } from "../../src/kernel/flow-context-vars.js";
import { DEFAULT_FLOWS } from "../../src/kernel/derive-task.js";
import { promptVarsRuntime, task } from "./helpers.js";
import { whenTurn } from "./s2-helpers.js";
import { runDispatchScenario } from "./scenario-helpers.js";
import { outcome } from "./test-env.js";

describe("large and unusual files merge without a cleanliness check", () => {
  it("merges a task with oversized, weights, and new-extension files in one pass with no extra turn", async () => {
    await runDispatchScenario({
      tasks: [task("odd-files")],
      script: (harness) => {
        harness.script(
          (req, ctx) => {
            fs.writeFileSync(
              path.join(req.cwd!, "big.bin"),
              Buffer.alloc(1024 * 1024 + 64, "x"),
            );
            fs.writeFileSync(
              path.join(req.cwd!, "model.pt"),
              "model weights\n",
              "utf8",
            );
            fs.writeFileSync(
              path.join(req.cwd!, "data.xyz"),
              "unusual extension\n",
              "utf8",
            );
            ctx.writeOutcome(
              outcome({
                ending: { ending: "integrate" },
                summary: "added benchmark files",
                changeSummary: "add big.bin, model.pt, and data.xyz",
              }),
            );
            return fakeTurnResult(req);
          },
          { when: whenTurn({ slug: "odd-files", step: "implement" }) },
        );
        harness.script(
          (req, ctx) => {
            ctx.writeOutcome(
              outcome({
                ending: { ending: "integrate" },
                summary: "accepted",
                qa: { verdict: "accept" },
              }),
            );
            return fakeTurnResult(req);
          },
          { when: whenTurn({ slug: "odd-files", step: "qa" }) },
        );
        harness.script(
          (req, ctx) => {
            ctx.writeOutcome(
              outcome({
                ending: { ending: "integrate" },
                summary: "approved",
                verdict: "approve",
                changeSummary: "add big.bin, model.pt, and data.xyz",
              }),
            );
            return fakeTurnResult(req);
          },
          { when: whenTurn({ slug: "odd-files", step: "review" }) },
        );
      },
      assert: ({ records, state, checkout }) => {
        expect(state.tasks["odd-files"]!.status).toBe("merged");
        const own = records.filter((r) => r.slug === "odd-files");
        expect(own.filter((r) => r.step === "implement")).toHaveLength(1);
        expect(own.filter((r) => r.step === "park")).toHaveLength(0);
        expect(own.filter((r) => r.step === "merge" && r.ok)).toHaveLength(1);
        const checks = own.filter((r) => r.step === "checks");
        expect(checks.length).toBeGreaterThanOrEqual(1);
        for (const run of checks) {
          expect((run.checks ?? []).some((c) => c.name === "cleanliness")).toBe(
            false,
          );
        }
        expect(fs.existsSync(path.join(checkout, "big.bin"))).toBe(true);
        expect(fs.existsSync(path.join(checkout, "model.pt"))).toBe(true);
        expect(fs.existsSync(path.join(checkout, "data.xyz"))).toBe(true);
      },
    });
  });

  it("omits cleanliness_revision from promptVars", () => {
    const vars = promptVars(
      promptVarsRuntime(),
      task("odd-files"),
      "/worktree",
      [],
      1,
      DEFAULT_FLOWS["implement-review"]!,
      undefined,
      "implement",
    );
    expect("cleanliness_revision" in vars).toBe(false);
  });

  it("rejects the removed cleanliness config key", () => {
    const parsed = repoConfigSchema.safeParse({
      cleanliness: {
        maxFileSizeBytes: 1024,
        allowedExtensions: ["ts"],
        allowedFiles: ["big.bin"],
      },
    });
    expect(parsed.success).toBe(false);
  });
});
