import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { fakeTurnResult } from "../../src/harness/fake/index.js";
import { repoConfigSchema } from "../../src/kernel/config.js";
import { promptVars } from "../../src/kernel/flow-context-vars.js";
import { builtinPrompts } from "../../src/kernel/prompts.js";
import { shippedFlow } from "./shipped-flows.js";
import { promptVarsRuntime, task } from "./helpers.js";
import { whenTurn } from "./s2-helpers.js";
import { runDispatchScenario } from "./scenario-helpers.js";
import { outcome } from "./test-env.js";

describe("large and unusual files trigger one cleanliness follow-up", () => {
  it("flags oversized, weights, and new-extension files once, accepts .factory/repo.yaml allowedFiles, and merges", async () => {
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
            fs.mkdirSync(path.join(req.cwd!, ".factory"), { recursive: true });
            fs.writeFileSync(
              path.join(req.cwd!, ".factory/repo.yaml"),
              "cleanliness:\n  allowedFiles: [big.bin, model.pt, data.xyz]\n",
              "utf8",
            );
            ctx.writeOutcome(
              outcome({
                ending: { ending: "integrate" },
                summary: "recorded allowed benchmark files",
                changeSummary: "keep benchmark files in repo config",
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
        expect(own.filter((r) => r.step === "implement")).toHaveLength(2);
        const cleanliness = own.filter((r) => r.step === "cleanliness");
        expect(cleanliness).toHaveLength(1);
        expect(cleanliness[0]!.ok).toBe(false);
        expect(cleanliness[0]!.checks?.[0]?.output).toContain("big.bin");
        expect(cleanliness[0]!.checks?.[0]?.output).toContain("model.pt");
        expect(cleanliness[0]!.checks?.[0]?.output).toContain("data.xyz");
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

  it("judges cleanliness against the turn record even when the agent committed, does not repeat, and never holds a merge", async () => {
    await runDispatchScenario({
      tasks: [task("self-commit")],
      script: (harness) => {
        harness.script(
          (req, ctx) => {
            fs.writeFileSync(
              path.join(req.cwd!, "weights.pt"),
              "weights\n",
              "utf8",
            );
            const add = Bun.spawnSync(["git", "add", "weights.pt"], {
              cwd: req.cwd!,
            });
            expect(add.exitCode).toBe(0);
            const commit = Bun.spawnSync(
              [
                "git",
                "-c",
                "user.name=Agent",
                "-c",
                "user.email=agent@example.com",
                "commit",
                "-m",
                "agent local commit",
              ],
              { cwd: req.cwd! },
            );
            expect(commit.exitCode).toBe(0);
            ctx.writeOutcome(
              outcome({
                ending: { ending: "integrate" },
                summary: "committed weights",
                changeSummary: "add weights.pt",
              }),
            );
            return fakeTurnResult(req);
          },
          { when: whenTurn({ slug: "self-commit", step: "implement" }) },
        );
        harness.script(
          (req, ctx) => {
            // Keep the flagged file with no edits: follow-up must not repeat or park.
            ctx.writeOutcome(
              outcome({
                ending: { ending: "integrate" },
                summary: "keeping weights.pt for fixture",
                changeSummary: "keep weights.pt",
              }),
            );
            return fakeTurnResult(req);
          },
          { when: whenTurn({ slug: "self-commit", step: "implement" }) },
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
          { when: whenTurn({ slug: "self-commit", step: "qa" }) },
        );
        harness.script(
          (req, ctx) => {
            ctx.writeOutcome(
              outcome({
                ending: { ending: "integrate" },
                summary: "approved",
                verdict: "approve",
                changeSummary: "add weights.pt",
              }),
            );
            return fakeTurnResult(req);
          },
          { when: whenTurn({ slug: "self-commit", step: "review" }) },
        );
      },
      assert: ({ records, state, checkout }) => {
        expect(state.tasks["self-commit"]!.status).toBe("merged");
        const own = records.filter((r) => r.slug === "self-commit");
        expect(own.filter((r) => r.step === "implement")).toHaveLength(2);
        const firstImpl = own.find((r) => r.step === "implement")!;
        expect(firstImpl.startTree).toBeDefined();
        expect(firstImpl.startTree).not.toBe(firstImpl.tree);
        const cleanliness = own.filter((r) => r.step === "cleanliness");
        expect(cleanliness).toHaveLength(1);
        expect(cleanliness[0]!.checks?.[0]?.output).toContain("weights.pt");
        expect(own.filter((r) => r.step === "park")).toHaveLength(0);
        expect(fs.existsSync(path.join(checkout, "weights.pt"))).toBe(true);
      },
    });
  });

  it("exposes cleanliness_revision in promptVars", () => {
    const runtime = { ...promptVarsRuntime(), prompts: builtinPrompts() };
    const vars = promptVars(
      runtime,
      task("odd-files"),
      "/worktree",
      [],
      1,
      shippedFlow("implement-review"),
      undefined,
      "implement",
    );
    expect(vars.cleanliness_revision).toBe("false");
    const followUp = promptVars(
      runtime,
      task("odd-files"),
      "/worktree",
      [],
      1,
      shippedFlow("implement-review"),
      {
        status: "ready",
        turns: 1,
        round: 1,
        launches: {},
        kind: "development",
        flow: "implement-review",
        phase: "implement",
        cleanlinessRevision: true,
      },
      "implement",
    );
    expect(followUp.cleanliness_revision).toBe("true");
  });

  it("accepts the cleanliness config key and rejects unknown subkeys", () => {
    const parsed = repoConfigSchema.safeParse({
      cleanliness: {
        maxFileSizeBytes: 1024,
        allowedExtensions: ["ts"],
        allowedFiles: ["big.bin"],
      },
    });
    expect(parsed.success).toBe(true);
    const bad = repoConfigSchema.safeParse({
      cleanliness: { unknownKey: true },
    });
    expect(bad.success).toBe(false);
  });
});
