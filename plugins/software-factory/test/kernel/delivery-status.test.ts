import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { makeTmp } from "../helpers/tmp.js";
import {
  architectDeliveryFindings,
  deliveryFindings,
  epicDeliveryFindings,
  parseDeliveryStatus,
} from "../../src/kernel/delivery-status.js";
import { createFolderStore } from "../../src/kernel/store.js";
import type { Outcome } from "../../src/kernel/types.js";

const INTENT = ["- [[Alpha]] a", "- [[Beta]] b", "- [[ctxOnly:Ctx]] c"].join(
  "\n",
);

const PLAN = [
  "## M1",
  "",
  "- alpha-task — do alpha",
  "  Mentions `prose-only` in prose.",
].join("\n");

const outcome = (decision: Outcome["decision"]): Outcome => ({
  status: "done",
  summary: "s",
  concerns: [],
  forward: [],
  decision,
});

describe("parseDeliveryStatus", () => {
  it("reads every part and the saga row", () => {
    const rows = parseDeliveryStatus(
      [
        "# Delivery",
        "- Alpha — satisfied: src/a.ts · planned: `t1` `t2` · tbd: later",
        "- Beta — in epic-x: planned",
      ].join("\n"),
    );
    expect(rows).toEqual([
      {
        slug: "Alpha",
        line: 2,
        satisfied: "src/a.ts",
        planned: ["t1", "t2"],
        tbd: "later",
      },
      {
        slug: "Beta",
        line: 3,
        planned: [],
        epic: "epic-x",
        epicStatus: "planned",
      },
    ]);
  });
});

describe("deliveryFindings", () => {
  const rows = (text: string) => parseDeliveryStatus(text);
  const slugs = ["Alpha", "Beta"];
  const plan = new Set(["alpha-task"]);

  it("accepts complete rows", () => {
    expect(
      deliveryFindings(
        rows("- Alpha — satisfied: x\n- Beta — planned: `alpha-task`"),
        slugs,
        plan,
        "continue",
      ),
    ).toEqual([]);
  });

  it("flags missing, duplicate, unknown, ctxOnly and gone-plan rows", () => {
    const findings = deliveryFindings(
      rows(
        [
          "- Alpha — satisfied: x",
          "- Alpha — satisfied: y",
          "- Ghost — satisfied: z",
          "- Ctx — satisfied: z",
          "- Beta — planned: `gone`",
        ].join("\n"),
      ),
      slugs,
      plan,
      "continue",
      new Set(["Ctx"]),
    );
    expect(findings.join("\n")).toMatch(/duplicate row for slug "Alpha"/);
    expect(findings.join("\n")).toMatch(/unknown intent slug "Ghost"/);
    expect(findings.join("\n")).toMatch(/ctxOnly/);
    expect(findings.join("\n")).toMatch(/`gone` is no task bullet/);
    expect(
      deliveryFindings(rows("- Alpha — satisfied: x"), slugs, plan, "continue"),
    ).toEqual(['delivery-status.md: no row for intent slug "Beta"']);
  });

  it("fails done on planned, tbd and saga-planned rows", () => {
    const text = [
      "- Alpha — satisfied: x · planned: `alpha-task`",
      "- Beta — in e: tbd",
    ].join("\n");
    expect(deliveryFindings(rows(text), slugs, plan, "done")).toHaveLength(2);
    expect(deliveryFindings(rows(text), slugs, plan, "continue")).toEqual([]);
    expect(
      deliveryFindings(
        rows("- Alpha — tbd: why\n- Beta — satisfied: y"),
        slugs,
        plan,
        "done",
      ),
    ).toHaveLength(1);
  });
});

describe("architectDeliveryFindings", () => {
  function setup(
    files: Record<string, string>,
    intent: string | null = INTENT,
  ) {
    const root = makeTmp("delivery-status");
    const goalDir = path.join(root, "goal");
    fs.mkdirSync(goalDir, { recursive: true });
    if (intent !== null)
      fs.writeFileSync(path.join(goalDir, "intent.md"), intent);
    for (const [name, text] of Object.entries(files)) {
      fs.writeFileSync(path.join(goalDir, name), text);
    }
    return { root, store: createFolderStore(goalDir, undefined, {}) };
  }

  it("fails when the file is missing", async () => {
    const { root, store } = setup({ "plan.md": PLAN });
    try {
      const findings = await architectDeliveryFindings(
        store,
        outcome("continue"),
        {
          checkDone: true,
        },
      );
      expect(findings[0]).toMatch(/delivery-status.md is missing/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("resolves planned refs against bullets, not prose", async () => {
    const { root, store } = setup({
      "plan.md": PLAN,
      "delivery-status.md":
        "- Alpha — planned: `alpha-task`\n- Beta — planned: `prose-only`",
    });
    try {
      const findings = await architectDeliveryFindings(
        store,
        outcome("continue"),
        {
          checkDone: true,
        },
      );
      expect(findings).toHaveLength(1);
      expect(findings[0]).toMatch(/`prose-only` is no task bullet/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("ignores a mid-line intent mention and accepts planned refs at the shipped bullet forms", async () => {
    const intent = [
      "- [[Alpha]] a",
      "",
      "Prose mentions `[[SliceSlug]]` and `[[ctxOnly:SliceSlug]]`.",
    ].join("\n");
    const plan = [
      "## M1",
      "",
      "- `alpha-task` (task) — do alpha",
      "- `beta-task` — do beta",
    ].join("\n");
    const run = async (row: string) => {
      const { root, store } = setup(
        { "plan.md": plan, "delivery-status.md": row },
        intent,
      );
      try {
        return await architectDeliveryFindings(store, outcome("continue"), {
          checkDone: true,
        });
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    };
    expect(await run("- Alpha — planned: `alpha-task` `beta-task`")).toEqual(
      [],
    );
    const gone = await run("- Alpha — planned: `alpha-task` `gone-task`");
    expect(gone).toHaveLength(1);
    expect(gone[0]).toMatch(/`gone-task` is no task bullet/);
  });

  it("fails done while a milestone awaits, unless the turn does not own the file", async () => {
    const { root, store } = setup({
      "plan.md": `${PLAN}\n\n## M2\n\n- awaits: spike-x\n`,
      "delivery-status.md": "- Alpha — satisfied: a\n- Beta — satisfied: b",
    });
    try {
      const done = await architectDeliveryFindings(store, outcome("done"), {
        checkDone: true,
      });
      expect(done).toHaveLength(1);
      expect(done[0]).toMatch(/milestone still awaits/);
      await expect(
        architectDeliveryFindings(store, outcome("done"), { checkDone: false }),
      ).resolves.toEqual([]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("still gates awaits and ctxOnly rows when the intent names no deliverable", async () => {
    const awaiting = `${PLAN}\n\n## M2\n\n- awaits: spike-x\n`;
    const ctxOnly = setup(
      {
        "plan.md": awaiting,
        "delivery-status.md": "- Ctx — satisfied: z",
      },
      "- [[ctxOnly:Ctx]] c",
    );
    const noIntent = setup({ "plan.md": awaiting }, null);
    try {
      const findings = await architectDeliveryFindings(
        ctxOnly.store,
        outcome("done"),
        { checkDone: true },
      );
      expect(findings).toHaveLength(2);
      expect(findings.join("\n")).toMatch(/ctxOnly/);
      expect(findings.join("\n")).toMatch(/milestone still awaits/);
      const absent = await architectDeliveryFindings(
        noIntent.store,
        outcome("done"),
        { checkDone: true },
      );
      expect(absent).toHaveLength(1);
      expect(absent[0]).toMatch(/milestone still awaits/);
    } finally {
      fs.rmSync(ctxOnly.root, { recursive: true, force: true });
      fs.rmSync(noIntent.root, { recursive: true, force: true });
    }
  });

  it("checks every row's parts when no intent resolves", async () => {
    const absent = setup(
      {
        "plan.md": PLAN,
        "delivery-status.md": [
          "- Alpha — planned: `alpha-task`",
          "- Beta — planned: `gone-task`",
          "- Gamma — tbd: later",
        ].join("\n"),
      },
      null,
    );
    const ctxOnly = setup(
      {
        "plan.md": PLAN,
        "delivery-status.md": "- Ctx — planned: `alpha-task`",
      },
      "- [[ctxOnly:Ctx]] c",
    );
    const pointer = setup(
      {
        "plan.md": PLAN,
        "delivery-status.md": "- Alpha — planned: `alpha-task`",
      },
      "# Goal\n\nBuild as specified in `MISSING.md`.\n",
    );
    const checkout = path.join(pointer.root, "repo");
    fs.mkdirSync(checkout, { recursive: true });
    try {
      const done = await architectDeliveryFindings(
        absent.store,
        outcome("done"),
        { checkDone: true },
      );
      expect(done).toEqual([
        'delivery-status.md:1: decision done while "Alpha" is planned',
        'delivery-status.md:2: "Beta" planned: `gone-task` is no task bullet in plan.md',
        'delivery-status.md:2: decision done while "Beta" is planned',
        'delivery-status.md:3: decision done while "Gamma" is tbd',
      ]);
      const cont = await architectDeliveryFindings(
        absent.store,
        outcome("continue"),
        { checkDone: true },
      );
      expect(cont).toEqual([
        'delivery-status.md:2: "Beta" planned: `gone-task` is no task bullet in plan.md',
      ]);
      expect(
        await architectDeliveryFindings(ctxOnly.store, outcome("done"), {
          checkDone: true,
        }),
      ).toEqual([
        'delivery-status.md:1: decision done while "Ctx" is planned',
        'delivery-status.md:1: "Ctx" is [[ctxOnly:Ctx]] context, not a deliverable; remove the row',
      ]);
      const missing = await architectDeliveryFindings(
        pointer.store,
        outcome("done"),
        { checkout, checkDone: true },
      );
      expect(missing).toHaveLength(2);
      expect(missing[0]).toContain("MISSING.md");
      expect(missing[1]).toBe(
        'delivery-status.md:1: decision done while "Alpha" is planned',
      );
    } finally {
      fs.rmSync(absent.root, { recursive: true, force: true });
      fs.rmSync(ctxOnly.root, { recursive: true, force: true });
      fs.rmSync(pointer.root, { recursive: true, force: true });
    }
  });

  const SAGA_PLAN = [
    "# Milestone 1",
    "",
    "## Architect register",
    "",
    "- epic `alpha` | architect `subarchitect` | plan `epics/alpha.md` | scope `src/alpha/**` | opened i1 | active",
    "",
    "## Milestone 1",
    "",
    "- goal-only — top work.",
  ].join("\n");

  /** Writes one epic's delivery status below a setup goal directory. */
  function epicStatus(root: string, epic: string, text: string): void {
    const dir = path.join(root, "goal", "epics", epic);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "delivery-status.md"), text);
  }

  it("rejects a full goal row for a slug an epic file carries", async () => {
    const { root, store } = setup(
      {
        "plan.md": SAGA_PLAN,
        "delivery-status.md": "- Alpha — satisfied: top",
      },
      "- [[Alpha]] a\n",
    );
    try {
      epicStatus(root, "alpha", "- Alpha — satisfied: epic");
      const findings = await architectDeliveryFindings(
        store,
        outcome("continue"),
        { checkDone: true },
      );
      expect(findings).toEqual([
        'delivery-status.md:1: "Alpha" moved to epic "alpha"; keep a summary row "- Alpha — in alpha: <status>"',
      ]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("rejects a summary row whose epic file lacks the slug", async () => {
    const { root, store } = setup(
      {
        "plan.md": SAGA_PLAN,
        "delivery-status.md": "- Alpha — in alpha: satisfied",
      },
      "- [[Alpha]] a\n",
    );
    try {
      epicStatus(root, "alpha", "- Other — satisfied: epic");
      const findings = await architectDeliveryFindings(
        store,
        outcome("continue"),
        { checkDone: true },
      );
      expect(findings).toEqual([
        'delivery-status.md:1: "Alpha" is in epic "alpha", whose epics/alpha/delivery-status.md has no row for it',
      ]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("rejects a summary row naming an unknown epic", async () => {
    const { root, store } = setup(
      {
        "plan.md": SAGA_PLAN,
        "delivery-status.md": "- Alpha — in ghost: satisfied",
      },
      "- [[Alpha]] a\n",
    );
    try {
      const findings = await architectDeliveryFindings(
        store,
        outcome("continue"),
        { checkDone: true },
      );
      expect(findings).toEqual([
        'delivery-status.md:1: "Alpha" names unknown epic "ghost"; the register has no such epic',
      ]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("resolves an epic row's planned refs against its own plan", async () => {
    const { root, store } = setup(
      {
        "plan.md": SAGA_PLAN,
        "delivery-status.md": "- Alpha — in alpha: planned",
      },
      "- [[Alpha]] a\n",
    );
    try {
      const epicPlan = path.join(root, "goal", "epics", "alpha.md");
      fs.mkdirSync(path.dirname(epicPlan), { recursive: true });
      fs.writeFileSync(epicPlan, "# Epic\n\n- a1 — epic work.");
      epicStatus(root, "alpha", "- Alpha — planned: `goal-only`");
      const findings = await epicDeliveryFindings(
        store,
        "alpha",
        outcome("continue"),
      );
      expect(findings).toEqual([
        'epics/alpha/delivery-status.md:1: "Alpha" planned: `goal-only` is no task bullet in epics/alpha.md',
      ]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("requires an epic file once a slug moves there and gates its done", async () => {
    const { root, store } = setup(
      {
        "plan.md": SAGA_PLAN,
        "delivery-status.md": "- Alpha — in alpha: planned",
      },
      "- [[Alpha]] a\n",
    );
    try {
      expect(
        await epicDeliveryFindings(store, "alpha", outcome("continue")),
      ).toEqual([
        "epics/alpha/delivery-status.md is missing: write it beside epics/alpha.md with one row per moved intent slug",
      ]);
      epicStatus(root, "alpha", "- Alpha — planned: `a1`");
      fs.writeFileSync(
        path.join(root, "goal", "epics", "alpha.md"),
        "# Epic\n\n- a1 — epic work.",
      );
      expect(
        await epicDeliveryFindings(store, "alpha", outcome("done")),
      ).toEqual([
        'epics/alpha/delivery-status.md:1: decision done while "Alpha" is planned',
      ]);
      epicStatus(root, "alpha", "- Alpha — satisfied: src/alpha");
      fs.appendFileSync(
        path.join(root, "goal", "epics", "alpha.md"),
        "\n## Later\n\n- awaits: spike-x\n",
      );
      expect(
        await epicDeliveryFindings(store, "alpha", outcome("done")),
      ).toEqual([
        "decision done while a milestone still awaits: - awaits: spike-x",
      ]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("needs no epic file when the goal file moves no slug", async () => {
    const { root, store } = setup(
      {
        "plan.md": SAGA_PLAN,
        "delivery-status.md": "- Alpha — satisfied: top",
      },
      "- [[Alpha]] a\n",
    );
    try {
      expect(
        await epicDeliveryFindings(store, "alpha", outcome("continue")),
      ).toEqual([]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
