import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { graphFindings, reconcileTurn } from "../../src/kernel/pm/reconcile.js";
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

  it("skips removed slugs on terminal tasks while still rejecting open tasks", async () => {
    const { runtime } = await pmSetup();
    fs.writeFileSync(
      path.join(runtime.store.goalDir, "intent.md"),
      "# Intent\n\n[[Cart]] Carts persist.\n",
    );
    const write = (slug: string, slugs: string[]) =>
      pmWriteTaskText(
        runtime,
        simpleTask(slug, `${slug}.txt`).replace(
          "source: plan",
          `relatedIntentSlugs: [${slugs.join(", ")}]\nsource: plan`,
        ),
      );
    write("merged-task", ["Removed"]);
    write("finished-task", ["Removed"]);
    write("cancelled-task", ["Removed"]);
    const terminalOnly = {
      tasks: {
        "merged-task": { status: "merged" },
        "finished-task": { status: "finished" },
        "cancelled-task": { status: "cancelled" },
      },
    } as unknown as State;
    const snapshot = await runtime.store.tasks.texts();
    expect(
      await graphFindings(
        runtime,
        { iteration: 1, state: terminalOnly, round: 1 },
        [],
        snapshot,
      ),
    ).toEqual([]);
    expect(
      (
        await reconcileTurn(
          runtime,
          { iteration: 1, state: terminalOnly, round: 1 },
          [],
          snapshot,
        )
      ).findings,
    ).toEqual([]);

    write("open-task", ["Removed"]);
    const withOpen = {
      tasks: {
        ...terminalOnly.tasks,
        "open-task": { status: "pending" },
      },
    } as unknown as State;
    const openSnapshot = await runtime.store.tasks.texts();
    const expected = [
      'task "open-task" relatedIntentSlugs names "Removed", which is not a [[Slug]] of the goal intent',
    ];
    expect(
      await graphFindings(
        runtime,
        { iteration: 1, state: withOpen, round: 1 },
        [],
        openSnapshot,
      ),
    ).toEqual(expected);
    expect(
      (
        await reconcileTurn(
          runtime,
          { iteration: 1, state: withOpen, round: 1 },
          [],
          openSnapshot,
        )
      ).findings,
    ).toEqual(expected);
  });

  it("skips an unresolvable intent ref when only terminal tasks name slugs", async () => {
    const { runtime } = await pmSetup();
    fs.writeFileSync(
      path.join(runtime.store.goalDir, "intent.md"),
      "# Intent\n\nAs specified in `docs/missing-intent.md`.\n",
    );
    const write = (slug: string, slugs: string[]) =>
      pmWriteTaskText(
        runtime,
        simpleTask(slug, `${slug}.txt`).replace(
          "source: plan",
          `relatedIntentSlugs: [${slugs.join(", ")}]\nsource: plan`,
        ),
      );
    write("merged-task", ["Cart"]);
    write("finished-task", ["Cart"]);
    write("cancelled-task", ["Cart"]);
    write("idle-task", []);
    const terminalNaming = {
      tasks: {
        "merged-task": { status: "merged" },
        "finished-task": { status: "finished" },
        "cancelled-task": { status: "cancelled" },
        "idle-task": { status: "pending" },
      },
    } as unknown as State;
    const snapshot = await runtime.store.tasks.texts();
    expect(
      await graphFindings(
        runtime,
        { iteration: 1, state: terminalNaming, round: 1 },
        [],
        snapshot,
      ),
    ).toEqual([]);

    write("open-task", ["Cart"]);
    const withOpenNaming = {
      tasks: {
        ...terminalNaming.tasks,
        "open-task": { status: "pending" },
      },
    } as unknown as State;
    const openSnapshot = await runtime.store.tasks.texts();
    const findings = await graphFindings(
      runtime,
      { iteration: 1, state: withOpenNaming, round: 1 },
      [],
      openSnapshot,
    );
    expect(findings).toHaveLength(1);
    expect(findings[0]).toContain("docs/missing-intent.md");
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
      "`relatedIntentSlugs` — the bullet's `reqs` slugs without brackets",
    );
  });
});
