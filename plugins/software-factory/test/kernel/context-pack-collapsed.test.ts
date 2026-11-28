import { describe, expect, it } from "bun:test";
import { SECTION_HEADINGS } from "../../src/kernel/context-pack/append.js";
import {
  type ContextPackInput,
  PACK_SECTIONS,
  renderContextData,
  renderContextPack,
} from "../../src/kernel/context-pack.js";
import { derive } from "../../src/kernel/derive.js";
import { task } from "./helpers.js";

const tasks = [task("a"), task("b", { deps: ["a"] })];

function sectionPackInput(): ContextPackInput {
  return {
    goal: "sections",
    iteration: 2,
    intentPath: "/goal/intent.md",
    planPath: "/goal/plan.md",
    checkout: "/wt/sections",
    integrationBranch: "factory/sections",
    headHash: "abcdef1234567890",
    recordsDir: "/goal/records",
    tasksDir: "/goal/tasks",
    dataPath: "/goal/iterations/2/context-data.json",
    tasks,
    state: derive(tasks, []),
    steers: [],
    setup: [],
    gates: [],
    forwarded: [],
    debts: [],
    planCheck: {
      iteration: 1,
      verdict: "architect",
      evidence: [{ item: "a", status: "missing", evidence: "no task file" }],
    },
  };
}

describe("collapsed pack sections", () => {
  it("points every section at a key the status data carries", () => {
    const data = JSON.parse(renderContextData(sectionPackInput())) as Record<
      string,
      unknown
    >;
    for (const section of PACK_SECTIONS) {
      expect(Object.hasOwn(data, section)).toBe(true);
    }
  });

  it("renders an unlisted section as one summary line and a link", () => {
    const input = sectionPackInput();
    const pack = renderContextPack(input);
    const block = pack
      .split("\n\n")
      .find((entry) => entry.startsWith(SECTION_HEADINGS.planCheck));
    expect(block?.split("\n")).toEqual([
      SECTION_HEADINGS.planCheck,
      "- iteration 1, verdict architect (1 evidence item)",
      `- full: ${input.dataPath} (#planCheck)`,
    ]);
    expect(pack).not.toContain("no task file");
  });

  it("pastes a listed section whole and drops its link", () => {
    const input = sectionPackInput();
    const pack = renderContextPack({ ...input, fullSections: ["planCheck"] });
    expect(pack).toContain("- a (missing): no task file");
    expect(pack).not.toContain("(#planCheck)");
    // The unlisted sections keep their links.
    expect(pack).toContain(`- full: ${input.dataPath} (#tasks)`);
  });

  it("drops the pack size when most sections collapse", () => {
    const input = sectionPackInput();
    const findings = Array.from({ length: 20 }, (_, i) => ({
      planLine: `- plan bullet ${i}`,
      finding:
        "the plan assumes a helper the repo lacks; name it or drop the assumption",
    }));
    const large = {
      ...input,
      planReview: {
        iteration: 1,
        reviewers: ["reviewer-a"],
        technical: findings,
        planNotes: [],
      },
    };
    const collapsed = renderContextPack(large);
    const expanded = renderContextPack({
      ...large,
      fullSections: PACK_SECTIONS,
    });
    expect(collapsed.length).toBeLessThan(expanded.length * 0.5);
  });

  it("refuses a collapsed section with no status data pointer", () => {
    const input = sectionPackInput();
    delete input.dataPath;
    expect(() => renderContextPack(input)).toThrow(
      "needs the status data path",
    );
  });
});
