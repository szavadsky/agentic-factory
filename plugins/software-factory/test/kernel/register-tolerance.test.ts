import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { makeTmp } from "../helpers/tmp.js";
import { architectDeliveryFindings } from "../../src/kernel/delivery-status.js";
import { derive, openRegisterTasks } from "../../src/kernel/derive.js";
import {
  parseArchitectRegister,
  type RegisterContext,
} from "../../src/kernel/register.js";
import { createFolderStore } from "../../src/kernel/store.js";
import type { Outcome } from "../../src/kernel/types.js";

const INTENT = ["- [[Alpha]] a", "- [[Beta]] b", "- [[ctxOnly:Ctx]] c"].join(
  "\n",
);

function register(...rows: string[]): string {
  return [
    "# Plan",
    "",
    "## Architect register",
    "",
    ...rows,
    "",
    "## Next",
    "",
  ].join("\n");
}

function ctx(patch: Partial<RegisterContext> = {}): RegisterContext {
  return { depth: 2, tasks: [], exists: () => true, ...patch };
}

const outcome = (decision: Outcome["decision"]): Outcome => ({
  status: "done",
  summary: "s",
  concerns: [],
  forward: [],
  decision,
});

function setup(files: Record<string, string>, intent: string | null = INTENT) {
  const root = makeTmp("register-tolerance");
  const goalDir = path.join(root, "goal");
  fs.mkdirSync(goalDir, { recursive: true });
  if (intent !== null)
    fs.writeFileSync(path.join(goalDir, "intent.md"), intent);
  for (const [name, text] of Object.entries(files)) {
    fs.writeFileSync(path.join(goalDir, name), text);
  }
  return { root, store: createFolderStore(goalDir, undefined, {}) };
}

const BROKEN_EPIC_ROW =
  "- epic `alpha` | architect `subarchitect` | plan `epics/alpha.md`";

describe("register tolerance", () => {
  it("tolerates an unreadable line that names no epic with a warning", () => {
    const parsed = parseArchitectRegister(
      register(
        "- epic `auth` | architect `subarchitect` | plan `epics/auth.md` | scope `src/auth/**` | opened i7 | active",
        "- none — goal-level plan only",
      ),
      ctx(),
    );
    expect(parsed.epics.map((row) => row.epic)).toEqual(["auth"]);
    expect(parsed.findings).toEqual([]);
    expect(parsed.warnings).toHaveLength(1);
    expect(parsed.warnings[0]).toMatch(/names no epic/);
  });

  it("tolerates the `- none — …` row even when it mentions epics", () => {
    const parsed = parseArchitectRegister(
      register("- none — goal-level plan only; no epics."),
      ctx(),
    );
    expect(parsed.epics).toEqual([]);
    expect(parsed.findings).toEqual([]);
    expect(parsed.warnings).toHaveLength(1);
    expect(parsed.warnings[0]).toMatch(/names no epic/);
  });

  it("tolerates a no-epic line that mentions the singular word epic", () => {
    const parsed = parseArchitectRegister(
      register("- none — no epic is needed for this goal."),
      ctx(),
    );
    expect(parsed.epics).toEqual([]);
    expect(parsed.findings).toEqual([]);
    expect(parsed.warnings).toHaveLength(1);
    expect(parsed.warnings[0]).toMatch(/names no epic/);
  });

  it("still rejects an unreadable row that names an epic", () => {
    const parsed = parseArchitectRegister(register(BROKEN_EPIC_ROW), ctx());
    expect(parsed.epics).toEqual([]);
    expect(parsed.warnings).toEqual([]);
    expect(parsed.findings).toHaveLength(1);
    expect(parsed.findings[0]).toMatch(/cannot be parsed/);
  });

  it("repairs an unreadable register row that names an epic, and tolerates one that names none", async () => {
    const plan = (row: string) =>
      [
        "# Milestone 1",
        "",
        "## Architect register",
        "",
        row,
        "",
        "## M1",
        "",
        "- alpha-task — do alpha",
      ].join("\n");
    const broken = setup({
      "plan.md": plan(BROKEN_EPIC_ROW),
      "delivery-status.md": "- Alpha — satisfied: x\n- Beta — satisfied: y",
    });
    const tolerated = setup({
      "plan.md": plan("- none — goal-level plan only"),
      "delivery-status.md": "- Alpha — satisfied: x\n- Beta — satisfied: y",
    });
    try {
      const findings = await architectDeliveryFindings(
        broken.store,
        outcome("continue"),
      );
      expect(findings).toHaveLength(1);
      expect(findings[0]).toMatch(/cannot be parsed/);
      expect(
        await architectDeliveryFindings(tolerated.store, outcome("continue")),
      ).toEqual([]);
    } finally {
      fs.rmSync(broken.root, { recursive: true, force: true });
      fs.rmSync(tolerated.root, { recursive: true, force: true });
    }
  });

  it("skips register findings at depth 1", async () => {
    const { root, store } = setup({
      "plan.md": [
        "# Milestone 1",
        "",
        "## Architect register",
        "",
        BROKEN_EPIC_ROW,
        "",
        "## M1",
        "",
        "- alpha-task — do alpha",
      ].join("\n"),
      "delivery-status.md": "- Alpha — satisfied: x\n- Beta — satisfied: y",
    });
    try {
      expect(
        await architectDeliveryFindings(store, outcome("continue"), {
          depth: 1,
          tasks: [{ slug: "ghost.work", epic: "ghost" }],
        }),
      ).toEqual([]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("reports open tasks naming unknown or closed epics at depth 2, ignoring closed tasks", async () => {
    const { root, store } = setup({
      "plan.md": [
        "# Milestone 1",
        "",
        "## Architect register",
        "",
        "- epic `alpha` | architect `subarchitect` | plan `epics/alpha.md` | scope `alpha/**` | opened i1 | active",
        "- epic `old` | architect `main` | plan `plan.md` | scope `old/**` | opened i1 | closed i2: done",
        "",
        "## M1",
        "",
        "- alpha-task — do alpha",
      ].join("\n"),
      "delivery-status.md": "- Alpha — satisfied: x\n- Beta — satisfied: y",
    });
    try {
      const explicit = await architectDeliveryFindings(
        store,
        outcome("continue"),
        {
          tasks: [
            { slug: "alpha.work", epic: "alpha" },
            { slug: "ghost.work", epic: "ghost" },
            { slug: "old.work", epic: "old" },
          ],
        },
      );
      expect(explicit).toHaveLength(2);
      expect(explicit.join("\n")).toContain(
        'task "ghost.work" names unknown epic "ghost"',
      );
      expect(explicit.join("\n")).toContain(
        'task "old.work" names closed epic "old" (closed i2)',
      );

      // When `tasks` is omitted, store-backed tasks are derived and merged tasks are ignored.
      const taskMd = (slug: string, epic: string) =>
        [
          "---",
          `slug: ${slug}`,
          `title: ${slug}`,
          "kind: development",
          "flow: implement-review",
          "deps: []",
          `scope: [${slug}.ts]`,
          `epic: ${epic}`,
          "source: plan",
          "---",
          "",
          "Work.",
          "",
        ].join("\n");
      fs.mkdirSync(store.tasksDir, { recursive: true });
      fs.writeFileSync(
        path.join(store.tasksDir, "ghost.open.md"),
        taskMd("ghost.open", "ghost"),
      );
      fs.writeFileSync(
        path.join(store.tasksDir, "ghost.done.md"),
        taskMd("ghost.done", "ghost"),
      );
      await store.appendRecord(
        {
          iteration: 1,
          slug: "ghost.done",
          step: "merge",
          round: 1,
          actor: "script",
        },
        { ok: true },
      );

      const tasks = await store.listTasks();
      const state = derive(tasks, await store.listRecords());
      const fromStore = await architectDeliveryFindings(
        store,
        outcome("continue"),
        { tasks: openRegisterTasks(tasks, state.tasks) },
      );
      expect(fromStore).toEqual([
        'task "ghost.open" names unknown epic "ghost"',
      ]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
