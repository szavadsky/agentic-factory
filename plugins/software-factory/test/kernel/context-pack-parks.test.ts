import { describe, expect, it } from "bun:test";
import {
  type ContextPackInput,
  PACK_SECTIONS,
  renderContextData,
  renderContextPack,
} from "../../src/kernel/context-pack.js";
import { derive } from "../../src/kernel/derive.js";
import { cause, script, task } from "./helpers.js";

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
    recordsDir: "/goal/records",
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
