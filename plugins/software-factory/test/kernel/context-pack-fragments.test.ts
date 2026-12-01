import { describe, expect, it } from "bun:test";
import { SECTION_HEADINGS } from "../../src/kernel/context-pack/append.js";
import {
  type ContextPackInput,
  PACK_SECTIONS,
  renderContextData,
  renderContextPack,
} from "../../src/kernel/context-pack.js";
import { derive } from "../../src/kernel/derive.js";
import { loadPromptLibrary } from "../../src/kernel/prompts.js";
import { makeTmp } from "../helpers/tmp.js";
import { cause, script, task } from "./helpers.js";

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

  it("lists each drained epic's cause and latest report beside the goal's own", () => {
    const input: ContextPackInput = {
      ...sectionPackInput(),
      epicPlanChecks: [
        {
          epic: "alpha",
          cause: "steer: s1 marked urgent",
          check: {
            iteration: 1,
            verdict: "architect",
            evidence: [
              {
                item: "alpha.build",
                status: "below-standard",
                evidence: "no gate covers alpha.txt",
              },
            ],
          },
        },
        { epic: "beta", cause: "steer: s3 marked urgent" },
      ],
    };
    const pack = renderContextPack({ ...input, fullSections: ["planCheck"] });
    const block = pack
      .split("\n\n")
      .find((entry) => entry.startsWith(SECTION_HEADINGS.planCheck))!;
    expect(block.split("\n")).toEqual([
      SECTION_HEADINGS.planCheck,
      "- iteration 1, verdict architect",
      "- a (missing): no task file",
      "- epic `alpha` drained: steer: s1 marked urgent",
      "  - iteration 1, verdict architect",
      "  - alpha.build (below-standard): no gate covers alpha.txt",
      "- epic `beta` drained: steer: s3 marked urgent",
      "  - no plan-check report",
    ]);
    const collapsed = renderContextPack(input);
    expect(collapsed).toContain(
      "drained epics: alpha iteration 1, verdict architect, beta no report",
    );
    const data = JSON.parse(renderContextData(input)) as {
      epicPlanChecks: unknown[];
    };
    expect(data.epicPlanChecks).toHaveLength(2);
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

/** A park retired by a base continuation, a live park, and the input both renders read. */
function parkedPackInput(): ContextPackInput {
  const parked = [
    task("base", { epic: "auth" }),
    task("base-next", { base: "base", epic: "auth" }),
    task("live"),
  ];
  const records = [
    script(1, {
      step: "park",
      slug: "base",
      ok: true,
      cause: cause("round limit"),
    }),
    script(2, { step: "merge", slug: "base-next", ok: true, commit: "abc" }),
    script(3, {
      step: "park",
      slug: "live",
      ok: true,
      cause: cause("gates: unit"),
    }),
  ];
  return {
    goal: "parks",
    iteration: 2,
    intentPath: "/goal/intent.md",
    planPath: "/goal/plan.md",
    checkout: "/wt/parks",
    integrationBranch: "factory/parks",
    headHash: "abcdef1234567890",
    tasksDir: "/goal/tasks",
    tasks: parked,
    state: derive(parked, records),
    steers: [],
    setup: [],
    gates: [],
    forwarded: [],
    debts: [],
  };
}

/** One section's body, from its heading to the next level-two heading. */
function packSection(pack: string, heading: string): string {
  const start = pack.indexOf(heading);
  const rest = pack.slice(start + heading.length);
  const end = rest.indexOf("\n## ");
  return end === -1 ? rest : rest.slice(0, end);
}

describe("pack park section", () => {
  it("hides a park retired by a base continuation from the markdown and the data", () => {
    const input = parkedPackInput();
    const pack = renderContextPack({ ...input, fullSections: PACK_SECTIONS });
    const data = JSON.parse(renderContextData(input));

    expect(
      packSection(
        pack,
        "## Parked by cause (terminal; continue via a new slug)",
      ),
    ).toBe("\n- live: gates: unit\n");
    expect(data.parked).toEqual([
      { slug: "live", cause: cause("gates: unit") },
    ]);
  });

  it("counts a retired park out of its epic's open tasks", () => {
    const pack = renderContextPack({
      ...parkedPackInput(),
      fullSections: PACK_SECTIONS,
    });

    expect(pack).toContain(
      "- `auth`: done — subarchitect no turn; 0 of 2 tasks open",
    );
  });

  it("names only the live park in a collapsed pack's park summary", () => {
    const pack = renderContextPack({
      ...parkedPackInput(),
      dataPath: "/goal/data.json",
    });
    expect(
      packSection(
        pack,
        "## Parked by cause (terminal; continue via a new slug)",
      ),
    ).toBe("\n- 1 parked task: live\n- full: /goal/data.json (#parked)\n");
    expect(pack).not.toContain("round limit");
  });
});

/** A pack carrying every section whose heading now renders from a fragment. */
function packInput(): ContextPackInput {
  const tasks = [task("alpha")];
  return {
    goal: "demo",
    iteration: 3,
    intentPath: "/goal/intent.md",
    planPath: "/goal/plan.md",
    checkout: "/wt/demo",
    integrationBranch: "factory/demo",
    headHash: "abcdef1234567890",
    tasksDir: "/goal/tasks",
    tasks,
    fullSections: PACK_SECTIONS,
    state: derive(tasks, []),
    steers: [],
    setup: [],
    gates: [],
    forwarded: [],
    debts: [
      {
        id: "r1#1",
        text: "tidy the register",
        calibration: "architect",
        source: "alpha implement r1",
        iteration: 1,
        seq: 1,
      },
    ],
    planReview: {
      iteration: 2,
      reviewers: ["reviewer"],
      technical: [{ planLine: "step 1", finding: "name the test" }],
      planNotes: [],
    },
    codeMap: ["src/kernel/ — 8 files"],
    spikeProposals: [
      {
        reason: "implementerFailure",
        label: "complete implementer failure",
        count: 3,
        iterations: [1],
        threshold: 3,
      },
    ],
  };
}

/** A library whose every pack heading fragment is a fixture, so no shipped text is read. */
function fixtureLibrary(overrides: Record<string, string> = {}) {
  return loadPromptLibrary({
    builtinDir: makeTmp("factory-pack-fragments-"),
    overrides: {
      "pack-plan-review": "## Fixture plan review",
      "pack-code-map": "## Fixture code map",
      "pack-parked-by-cause": "## Fixture parked",
      "pack-debt-register": "## Fixture debt register",
      "pack-spike-proposals": "- fixture spike rule",
      ...overrides,
    },
  });
}

describe("context pack prompt fragments", () => {
  it("renders every instruction heading through the supplied prompt library", () => {
    const pack = renderContextPack(packInput(), fixtureLibrary());
    for (const heading of [
      "## Fixture plan review",
      "## Fixture code map",
      "## Fixture debt register",
      "- fixture spike rule",
    ]) {
      expect(pack).toContain(heading);
    }
  });

  it("renders a collapsed section's heading through the supplied prompt library", () => {
    const pack = renderContextPack(
      {
        ...packInput(),
        dataPath: "/goal/data.json",
        fullSections: PACK_SECTIONS.filter((section) => section !== "debts"),
      },
      fixtureLibrary({ "pack-debt-register": "## Custom debt register" }),
    );
    expect(pack).toContain("## Custom debt register");
    expect(pack).toContain("(#debts)");
  });
});
