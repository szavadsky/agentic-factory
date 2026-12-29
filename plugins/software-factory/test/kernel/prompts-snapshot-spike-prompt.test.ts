import { describe, expect, it } from "bun:test";
import { FakeHarness } from "../../src/harness/fake/index.js";
import { promptVars } from "../../src/kernel/flow-context.js";
import { loadPromptLibrary } from "../../src/kernel/prompts.js";
import { formatReviewFindings } from "../../src/kernel/record.js";
import { makeTmp } from "../helpers/tmp.js";
import { rec, task } from "./helpers.js";
import { cleanupFlowRepo, makeRuntime, setupFlowRepo } from "./s2-helpers.js";
import { outcome } from "./test-env.js";

const AUTHOR_REVIEWER = `{% include "author/{{ author }}/body" %}\n{% include "author/{{ author }}/review" %}`;

/** A fixture library: the reviewer includes whatever fragments its author names. */
function fixtureLibrary(fragments: Record<string, string>) {
  return loadPromptLibrary({
    builtinDir: makeTmp("factory-author-prompts-"),
    overrides: { reviewer: AUTHOR_REVIEWER, ...fragments },
  });
}

function reviewerIncludesAuthorSBody() {
  it("renders the author's body, then its duties", () => {
    const lib = fixtureLibrary({
      "include/author/alpha/body": "Alpha body.",
      "include/author/alpha/review": "Alpha duties.",
    });
    expect(lib.render("reviewer", { author: "alpha" })).toBe(
      "Alpha body.\nAlpha duties.",
    );
  });

  it("fails loudly when the author has no body", () => {
    const lib = fixtureLibrary({ "include/author/nobody/review": "Duties." });
    expect(() => lib.render("reviewer", { author: "nobody" })).toThrow(
      'Prompt fragment "include/author/nobody/body" not found',
    );
  });

  it("fails loudly, by name, when the author has no duties", () => {
    const lib = fixtureLibrary({ "include/author/nobody/body": "Body." });
    expect(() => lib.render("reviewer", { author: "nobody" })).toThrow(
      'Prompt fragment "include/author/nobody/review" not found',
    );
  });
}

function registerReviewFindingsCarryPart1(): void {
  it("formats the review outcome whole: summary first, then concerns and forward", () => {
    const summary =
      "1. src/x.ts:41 needs a null check\n2. test/y.ts:9 asserts nothing";
    const text = formatReviewFindings(
      outcome({
        ending: { ending: "integrate" },
        summary,
        concerns: [
          {
            kind: "debt",
            text: "retry helper duplicates backoff",
            evidence: "src/z.ts:3",
          },
        ],
        forward: ["split the helper next iteration"],
      }),
    );
    expect(text).toContain(summary);
    expect(text.split("\n")[0]).toBe("1. src/x.ts:41 needs a null check");
    const summaryAt = text.indexOf("1. src/x.ts:41");
    const concernAt = text.indexOf("retry helper duplicates backoff");
    const forwardAt = text.indexOf("split the helper next iteration");
    expect(summaryAt).toBeGreaterThanOrEqual(0);
    expect(concernAt).toBeGreaterThan(summaryAt);
    expect(forwardAt).toBeGreaterThan(concernAt);
  });
}

function registerReviewFindingsCarryPart2(): void {
  it("carries a summary-only changes review into findings and prior_findings", async () => {
    const { repo, goal } = setupFlowRepo();
    try {
      const runtime = await makeRuntime(repo, goal, {
        fake: new FakeHarness({ id: "fake" }),
      });
      const taskFile = task("alpha", { scope: ["alpha-area"] });
      const flow = runtime.configs.process.flows["implement-review"]!;
      const summary = "1. src/x.ts:41 needs a null check";
      const records = [
        rec(1, { slug: "alpha", step: "implement", round: 1 }),
        rec(2, {
          slug: "alpha",
          step: "review",
          round: 1,
          outcome: outcome({
            ending: { ending: "integrate" },
            summary,
            verdict: "changes",
          }),
        }),
      ];
      const vars = promptVars(
        runtime,
        taskFile,
        "/worktrees/demo-tasks/alpha",
        records,
        2,
        flow,
      );
      expect(vars.findings).toContain(summary);
      expect(vars.prior_findings).toContain(summary);
    } finally {
      cleanupFlowRepo(repo);
    }
  });
}

describe("reviewer includes its author's body", () => {
  reviewerIncludesAuthorSBody();
});

describe("review findings carry", () => {
  registerReviewFindingsCarryPart1();

  registerReviewFindingsCarryPart2();
});
