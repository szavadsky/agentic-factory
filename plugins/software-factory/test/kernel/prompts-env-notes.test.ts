import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  type FakeHarness,
  fakeTurnIdentity,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { task } from "./helpers.js";
import { whenTurn } from "./s2-helpers.js";
import { runDispatchScenario } from "./scenario-helpers.js";
import { outcome } from "./test-env.js";
import { promptWithFolder } from "./launch-folder-helpers.js";

const SLUGS = ["alpha", "beta", "gamma"] as const;

/** Each implementer writes its task's file; every review approves. */
function scriptTurns(harness: FakeHarness): void {
  for (const slug of SLUGS)
    harness.script(
      (req, ctx) => {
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
        return fakeTurnResult(req);
      },
      { when: whenTurn({ slug, step: "implement" }) },
    );
  harness.script(
    (req, ctx) => {
      ctx.writeOutcome(
        outcome({
          ending: { ending: "integrate" },
          summary: "approved",
          verdict: "approve",
          changeSummary: "approve change",
        }),
      );
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: "review" }) },
  );
}

function promptsFor(harness: FakeHarness, step: string): string[] {
  return harness.calls
    .filter((call) => fakeTurnIdentity(call).step === step)
    .map((call) => promptWithFolder(call));
}

/** The prompt whose turn block names the task's file. */
function promptFor(prompts: string[], slug: string): string {
  const prompt = prompts.find((text) => text.includes(`tasks/${slug}.md`));
  if (prompt === undefined)
    throw new Error(`no implementer prompt for "${slug}"`);
  return prompt;
}

describe("task environment notes", () => {
  it.skipIf(process.platform === "win32")(
    "renders each task's own notes in its implementer prompt, never the reviewer's",
    async () => {
      await runDispatchScenario({
        tasks: [
          task("alpha", {
            scope: ["alpha.txt"],
            envNotes: [
              "bun install needs the network",
              "alpha.test.ts flakes on its first run",
            ],
          }),
          task("beta", {
            scope: ["beta.txt"],
            envNotes: ["beta gate needs a free port"],
          }),
          task("gamma", { scope: ["gamma.txt"] }),
        ],
        script: scriptTurns,
        assert: ({ harness }) => {
          const implementer = promptsFor(harness, "implement");
          expect(implementer).toHaveLength(SLUGS.length);
          const alpha = promptFor(implementer, "alpha");
          expect(alpha).toContain("- bun install needs the network");
          expect(alpha).toContain("- alpha.test.ts flakes on its first run");
          expect(alpha).not.toContain("beta gate needs a free port");
          const beta = promptFor(implementer, "beta");
          expect(beta).toContain("- beta gate needs a free port");
          expect(beta).not.toContain("bun install needs the network");
          const gamma = promptFor(implementer, "gamma");
          expect(gamma).not.toContain("- bun install needs the network");
          expect(gamma).not.toContain(
            "- alpha.test.ts flakes on its first run",
          );
          expect(gamma).not.toContain("- beta gate needs a free port");

          const reviews = promptsFor(harness, "review");
          expect(reviews).toHaveLength(SLUGS.length);
          for (const review of reviews) {
            expect(review).not.toContain("- bun install needs the network");
            expect(review).not.toContain(
              "- alpha.test.ts flakes on its first run",
            );
            expect(review).not.toContain("- beta gate needs a free port");
          }
        },
      });
    },
  );
});
