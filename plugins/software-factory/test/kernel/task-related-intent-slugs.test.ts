import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { graphFindings } from "../../src/kernel/pm/reconcile.js";
import { loadPrompts } from "../../src/kernel/prompts.js";
import { parseTaskFile, renderTaskFile } from "../../src/kernel/tasks.js";
import type {
  ProcessConfig,
  RunConfig,
  State,
} from "../../src/kernel/types.js";
import { makeTmp } from "../helpers/tmp.js";
import { simpleTask } from "./e2e-helpers.js";
import { TEST_BOUNDARY } from "./helpers.js";
import { pmSetup, pmWriteTaskText } from "./pm-reconciliation-helpers.js";

const PM_VARS = {
  iteration: "1",
  pm_mode: "derive",
  epic: "",
  epic_scoped: "false",
  epics_attributable: "false",
  intent_path: "/g/intent.md",
  plans: "- goal: /g/plan.md",
  plan_diff: "none",
  tasks_dir: "/g/tasks",
  existing_tasks: "none",
  repair: "",
  steers: "none",
  concerns: "none",
  holds_dir: "/g/mailbox/holds",
  stalls: "none",
  plan_checks: "none",
  outcome_path: "/g/outcome.yaml",
  validate_cmd: "validate",
};

const INTENT =
  "# Intent\n\n[[Cart]] Carts persist.\n\n[[ctxOnly:Legacy]] Old.\n";

async function findingsFor(related: string | undefined, intent = INTENT) {
  const { runtime } = await pmSetup();
  fs.writeFileSync(path.join(runtime.store.goalDir, "intent.md"), intent);
  const base = simpleTask("a", "a.txt");
  pmWriteTaskText(
    runtime,
    related === undefined
      ? base
      : base.replace(
          "source: plan",
          `relatedIntentSlugs: ${related}\nsource: plan`,
        ),
  );
  const state = { tasks: {} } as unknown as State;
  return graphFindings(
    runtime,
    { iteration: 1, state, round: 1 },
    [],
    new Map(),
  );
}

describe("task relatedIntentSlugs", () => {
  it("parses shape-only, defaulting to an empty list", () => {
    const text = simpleTask("a", "a.txt");
    expect(parseTaskFile(text, "a").relatedIntentSlugs).toEqual([]);
    const named = text.replace(
      "source: plan",
      "relatedIntentSlugs: [Nope]\nsource: plan",
    );
    expect(parseTaskFile(named, "a").relatedIntentSlugs).toEqual(["Nope"]);
  });

  it("refuses a non-list value and round-trips through render", () => {
    const bad = simpleTask("a", "a.txt").replace(
      "source: plan",
      "relatedIntentSlugs: Cart\nsource: plan",
    );
    expect(() => parseTaskFile(bad, "a")).toThrow(
      /relatedIntentSlugs.*list of non-empty strings/,
    );
    const named = simpleTask("a", "a.txt").replace(
      "source: plan",
      "relatedIntentSlugs: [Cart]\nsource: plan",
    );
    const task = parseTaskFile(named, "a");
    expect(parseTaskFile(renderTaskFile(task), "a").relatedIntentSlugs).toEqual(
      ["Cart"],
    );
  });

  it("accepts a missing field, an empty list and a deliverable slug", async () => {
    expect(await findingsFor(undefined)).toEqual([]);
    expect(await findingsFor("[]")).toEqual([]);
    expect(await findingsFor("[Cart]")).toEqual([]);
  });

  it("rejects a slug absent from the intent", async () => {
    const findings = await findingsFor("[Cart, Ghost]");
    expect(findings).toEqual([
      'task "a" relatedIntentSlugs names "Ghost", which is not a [[Slug]] of the goal intent',
    ]);
  });

  it("rejects a ctxOnly slug like an unknown one", async () => {
    const findings = await findingsFor("[Legacy]");
    expect(findings).toHaveLength(1);
    expect(findings[0]).toContain("ctxOnly");
  });

  it("rejects any slug when the intent is absent", async () => {
    const { runtime } = await pmSetup();
    pmWriteTaskText(
      runtime,
      simpleTask("a", "a.txt").replace(
        "source: plan",
        "relatedIntentSlugs: [Cart]\nsource: plan",
      ),
    );
    const state = { tasks: {} } as unknown as State;
    const findings = await graphFindings(
      runtime,
      { iteration: 1, state, round: 1 },
      [],
      new Map(),
    );
    expect(findings).toHaveLength(1);
    expect(findings[0]).toContain('"Cart"');
  });
});

describe("related intent slugs in the prompts", () => {
  it("renders the reqs instruction for the architect and the PM", () => {
    const builtin = loadPrompts(
      { flows: {}, boundary: TEST_BOUNDARY, reminders: 1 } as ProcessConfig,
      makeTmp("related-slugs-prompts-"),
      { run: {} as RunConfig },
    );
    const plan = builtin.render("plan-standard", {
      tiers: "default",
      task_types: "",
    });
    expect(plan).toContain("reqs: [[Slug]]");
    expect(plan).toContain("foundational or exploratory");
    const pm = builtin.render("pm", PM_VARS);
    expect(pm).toContain(
      "`relatedIntentSlugs` — the slugs in the bullet's `reqs:",
    );
  });
});
