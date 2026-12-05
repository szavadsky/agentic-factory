import { describe, expect, it } from "bun:test";
import { makeCause } from "../../src/kernel/cause.js";
import {
  type ContextPackInput,
  type OutsideChange,
  outsideChanges,
  PACK_SECTIONS,
  renderContextData,
  renderContextPack,
} from "../../src/kernel/context-pack.js";
import { derive } from "../../src/kernel/derive.js";
import { loadPromptLibrary } from "../../src/kernel/prompts.js";
import { recordDirName } from "../../src/kernel/store.js";
import { makeTmp } from "../helpers/tmp.js";
import { script, task } from "./helpers.js";

const DETAIL_A =
  "commit on the integration checkout /wt/demo: HEAD moved to abcdef1234";
const DETAIL_B = "HEAD moved in /repo/root to 1234567890";

function packInput(outside: OutsideChange[] | undefined): ContextPackInput {
  const tasks = [task("alpha"), task("beta")];
  return {
    goal: "demo",
    iteration: 2,
    intentPath: "/goal/intent.md",
    planPath: "/goal/plan.md",
    checkout: "/wt/demo",
    integrationBranch: "factory/demo",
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
    ...(outside === undefined ? {} : { outsideChanges: outside }),
    fullSections: PACK_SECTIONS,
  };
}

function fixtureLibrary(overrides: Record<string, string> = {}) {
  return loadPromptLibrary({
    builtinDir: makeTmp("factory-pack-outside-"),
    overrides: {
      "pack-plan-review": "## Fixture plan review",
      "pack-code-map": "## Fixture code map",
      "pack-parked-by-cause": "## Fixture parked",
      "pack-debt-register": "## Fixture debt register",
      "pack-spike-proposals": "- fixture spike rule",
      "pack-outside-changes": "## Fixture outside changes",
      ...overrides,
    },
  });
}

describe("outsideChanges", () => {
  it("groups repeated incidents by whole detail text with record ids in seq order", () => {
    const records = [
      script(12, {
        iteration: 1,
        slug: "alpha",
        step: "containment",
        round: 1,
        ok: true,
        cause: makeCause("outside-change", DETAIL_A),
      }),
      script(13, {
        iteration: 1,
        slug: "beta",
        step: "containment",
        round: 1,
        ok: true,
        cause: makeCause("outside-change", DETAIL_A),
      }),
      script(14, {
        iteration: 1,
        slug: "alpha",
        step: "containment",
        round: 1,
        ok: true,
        cause: makeCause("outside-change", DETAIL_B),
      }),
    ];
    const groups = outsideChanges(records);
    expect(groups).toHaveLength(2);
    // Sorted by detail; the shared detail carries both record ids.
    const first = groups[0];
    const second = groups[1];
    expect(first?.detail).toBe(DETAIL_A);
    expect(first?.records).toEqual([
      recordDirName(12, records[0]!),
      recordDirName(13, records[1]!),
    ]);
    expect(second?.detail).toBe(DETAIL_B);
    expect(second?.records).toEqual([recordDirName(14, records[2]!)]);
  });

  it("keeps details that differ by one character separate and ignores other records", () => {
    const near = `${DETAIL_A}x`;
    const records = [
      script(21, {
        slug: "alpha",
        step: "containment",
        ok: true,
        cause: makeCause("outside-change", DETAIL_A),
      }),
      script(22, {
        slug: "beta",
        step: "containment",
        ok: true,
        cause: makeCause("outside-change", near),
      }),
      script(23, {
        slug: "alpha",
        step: "containment",
        ok: true,
        cause: makeCause("containment", DETAIL_A),
      }),
      script(24, {
        slug: "alpha",
        step: "merge",
        ok: true,
        cause: makeCause("outside-change", DETAIL_A),
      }),
    ];
    const groups = outsideChanges(records);
    expect(groups.map((entry) => entry.detail).sort()).toEqual(
      [DETAIL_A, near].sort(),
    );
    expect(
      groups.find((entry) => entry.detail === DETAIL_A)!.records,
    ).toHaveLength(1);
  });

  it("returns no groups without incidents", () => {
    expect(outsideChanges([])).toEqual([]);
  });
});

describe("pack outside-changes section", () => {
  it("shows each detail once with its record ids", () => {
    const detail = DETAIL_A;
    const records = [
      script(12, {
        iteration: 1,
        slug: "alpha",
        step: "containment",
        round: 1,
        ok: true,
        cause: makeCause("outside-change", detail),
      }),
      script(13, {
        iteration: 1,
        slug: "beta",
        step: "containment",
        round: 1,
        ok: true,
        cause: makeCause("outside-change", detail),
      }),
    ];
    const input = packInput(outsideChanges(records));
    const pack = renderContextPack(input);
    const idA = recordDirName(12, records[0]!);
    const idB = recordDirName(13, records[1]!);
    expect(pack).toContain("## Outside changes");
    // One line carries the verbatim detail plus both record ids.
    const occurrences = pack.split(detail).length - 1;
    expect(occurrences).toBe(1);
    expect(pack).toContain(`- ${detail} (records: ${idA}, ${idB})`);
    const data = JSON.parse(renderContextData(input)) as {
      outsideChanges: OutsideChange[];
    };
    expect(data.outsideChanges).toEqual([{ detail, records: [idA, idB] }]);
  });

  it("is absent with no incidents", () => {
    expect(renderContextPack(packInput(undefined))).not.toContain(
      "Outside changes",
    );
    expect(renderContextPack(packInput([]))).not.toContain("Outside changes");
    const data = JSON.parse(renderContextData(packInput(undefined))) as {
      outsideChanges: unknown;
    };
    expect(data.outsideChanges).toEqual([]);
  });

  it("collapses to a summary and pointer when the preparer omits it", () => {
    const records = [
      script(12, {
        iteration: 1,
        slug: "alpha",
        step: "containment",
        round: 1,
        ok: true,
        cause: makeCause("outside-change", DETAIL_A),
      }),
    ];
    const input: ContextPackInput = {
      ...packInput(outsideChanges(records)),
      fullSections: [],
    };
    const pack = renderContextPack(input);
    expect(pack).toContain("## Outside changes");
    expect(pack).toContain("- 1 outside change");
    expect(pack).toContain("(#outsideChanges)");
    expect(pack).not.toContain(DETAIL_A);
  });

  it("renders the heading through the supplied prompt library", () => {
    const records = [
      script(12, {
        iteration: 1,
        slug: "alpha",
        step: "containment",
        round: 1,
        ok: true,
        cause: makeCause("outside-change", DETAIL_A),
      }),
    ];
    const pack = renderContextPack(
      packInput(outsideChanges(records)),
      fixtureLibrary(),
    );
    expect(pack).toContain("## Fixture outside changes");
    const collapsed = renderContextPack(
      {
        ...packInput(outsideChanges(records)),
        fullSections: PACK_SECTIONS.filter(
          (section) => section !== "outsideChanges",
        ),
      },
      fixtureLibrary({ "pack-outside-changes": "## Custom outside" }),
    );
    expect(collapsed).toContain("## Custom outside");
    expect(collapsed).toContain("(#outsideChanges)");
  });
});
