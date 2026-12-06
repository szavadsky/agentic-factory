import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import yaml from "yaml";
import { recordedConcernId } from "../../src/core/concerns.js";
import { fakeTurnResult } from "../../src/harness/fake/index.js";
import { appendForwarded } from "../../src/kernel/context-pack/append.js";
import { funnelSections } from "../../src/kernel/context-pack/funnel.js";
import type { ContextPackInput } from "../../src/kernel/context-pack.js";
import { openConcerns } from "../../src/kernel/context-pack.js";
import { openDebts } from "../../src/kernel/derive.js";
import { holdsDir } from "../../src/kernel/mailbox.js";
import { concernWrites } from "../../src/kernel/pm/routes/concern-funnel.js";
import { runStallPm, unmarkedConcerns } from "../../src/kernel/pm.js";
import { parseTaskFile, renderTaskFile } from "../../src/kernel/tasks.js";
import type { State, StepRecord } from "../../src/kernel/types.js";
import { CONCERN_ID, stallWithConcern } from "./concerns-funnel-helpers.js";
import { rec, task } from "./helpers.js";
import { cleanupFlowRepo, whenTurn } from "./s2-helpers.js";
import { outcome } from "./test-env.js";

const STALE = { kind: "risk", calibration: "architect", text: "old note" };
const CROSS = {
  kind: "risk",
  calibration: "architect",
  text: "the interface changes across layers",
};
const DEBT = {
  kind: "debt",
  calibration: "architect",
  text: "tidy the local helper",
  id: "r1#0",
};

function raised(seq: number, slug: string, ...concerns: object[]): StepRecord {
  return rec(seq, {
    slug,
    outcome: { status: "done", summary: "x", concerns, forward: [] } as never,
  });
}

function landed(seq: number, slug: string, step = "merge"): StepRecord {
  return rec(seq, { slug, step, ok: true } as Partial<StepRecord>);
}

const STALE_ID = recordedConcernId({ kind: "risk", text: STALE.text });
const CROSS_ID = recordedConcernId({ kind: "risk", text: CROSS.text });

function sections(
  records: StepRecord[],
  tasks = [task("owner", { concerns: [DEBT.id] })],
) {
  return funnelSections({
    concernRecords: records,
    debtRecords: records,
    tasks,
    scope: { holds: [{ steer: STALE_ID, closed: "fixed on head" }] },
    planText: "",
  });
}

describe("concern funnel", () => {
  const base = [raised(1, "a", DEBT, STALE, CROSS)];

  it("leaves only the cross-layer concern in the pack, with two digest lines", () => {
    const { forwarded, debts, handled = [] } = sections(base);
    expect(forwarded.map((concern) => concern.id)).toEqual([CROSS_ID]);
    expect(debts).toEqual([]);
    expect(handled.map((item) => item.how)).toEqual([
      "closed as stale: fixed on head",
      "folded into owner",
    ]);
    const lines: string[] = [];
    appendForwarded(lines, {
      forwarded,
      handled,
      holds: [],
    } as unknown as ContextPackInput);
    expect(lines.filter((line) => line.includes("handled below"))).toHaveLength(
      2,
    );
  });

  it("returns an owned debt when its task is cancelled", () => {
    const records = [...base, rec(2, { slug: "owner", step: "cancel" })];
    expect(sections(records).debts.map((debt) => debt.id)).toEqual([DEBT.id]);
  });

  it("keeps a merged owner's item gone until a later or the owner's own record raises it", () => {
    const owned = [task("owner", { concerns: [DEBT.id, CROSS_ID] })];
    const merged = [...base, landed(2, "owner")];
    expect(openDebts(merged, "", owned)).toEqual([]);
    expect(sections(merged, owned).forwarded).toEqual([]);
    const own = [
      ...merged.slice(0, 1),
      raised(2, "owner", CROSS),
      landed(3, "owner"),
    ];
    expect(sections(own, owned).forwarded.map((c) => c.id)).toEqual([CROSS_ID]);
    const later = [...merged, raised(4, "b", CROSS)];
    expect(sections(later, owned).forwarded.map((c) => c.id)).toEqual([
      CROSS_ID,
    ]);
  });

  it("suppresses an owned concern only while its task is open", () => {
    const owned = [task("owner", { concerns: [CROSS_ID] })];
    expect(sections(base, owned).forwarded).toEqual([]);
  });
});

describe("concern writes", () => {
  const state = {
    tasks: { open: { status: "pending" }, busy: { status: "running" } },
  } as unknown as State;
  const run = (tasks: ReturnType<typeof task>[], before = new Map()) =>
    concernWrites({
      iteration: 3,
      state,
      before,
      tasks,
      keys: new Set(["k1"]),
      taskTypes: undefined,
    });

  it("accepts a fold into a pending task and a milestone follow-up", () => {
    const before = new Map([["open", renderTaskFile(task("open"))]]);
    const writes = run(
      [
        task("open", { concerns: ["k1"] }),
        task("new", {
          concerns: ["k1"],
          milestone: "m1",
          source: "concern: 3",
        }),
      ],
      before,
    );
    expect(writes.findings).toEqual([]);
    expect([...writes.folded]).toEqual(["open"]);
    expect([...writes.filed]).toEqual(["new"]);
  });

  it("refuses an unknown key, a started task, and a follow-up without milestone or concern", () => {
    const before = new Map([["busy", renderTaskFile(task("busy"))]]);
    const findings = run(
      [
        task("busy", { concerns: ["k1"] }),
        task("open", { concerns: ["nope"] }),
        task("new", { source: "concern: 3" }),
      ],
      before,
    ).findings.join("\n");
    expect(findings).toContain("folds only into a pending task");
    expect(findings).toContain('cites "nope"');
    expect(findings).toContain("names no milestone");
    expect(findings).toContain("cites no concern");
  });
});

describe("concerns turn", () => {
  it("keeps a folded concern unmarked so cancelling the task returns it to the PM", async () => {
    const { repo, runtime, harness, state } = await stallWithConcern();
    try {
      harness.script(
        (req, ctx) => {
          const file = path.join(runtime.store.tasksDir, "gamma.md");
          const current = parseTaskFile(fs.readFileSync(file, "utf8"), "gamma");
          fs.writeFileSync(
            file,
            renderTaskFile({ ...current, concerns: [CONCERN_ID] }),
            "utf8",
          );
          ctx.writeOutcome(
            outcome({
              summary: "folded the concern into gamma",
              stallRoutes: [
                { slug: "alpha", action: "leave", reason: "needs a ruling" },
              ],
            }),
          );
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "pm" }) },
      );
      const result = await runStallPm(runtime, {
        iteration: 1,
        state,
        slugs: ["alpha"],
        cwd: runtime.paths.goalCheckout,
      });
      expect(result.left).toEqual(["alpha"]);
      expect(
        fs.existsSync(path.join(holdsDir(runtime.store), `${CONCERN_ID}.yaml`)),
      ).toBe(false);
      const tasks = await runtime.store.listTasks();
      expect(await unmarkedConcerns(runtime)).toEqual([]);
      expect(openConcerns(await runtime.store.listRecords(), tasks)).toEqual(
        [],
      );
      await runtime.store.appendRecord(
        {
          iteration: 1,
          slug: "gamma",
          step: "cancel",
          round: 1,
          actor: "script",
        },
        { ok: true },
      );
      const back = await unmarkedConcerns(runtime);
      expect(back.map((concern) => concern.id)).toEqual([CONCERN_ID]);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);

  it("closes a stale concern with a closed hold the PM wrote", async () => {
    const { repo, runtime, harness, state } = await stallWithConcern();
    try {
      harness.script(
        (req, ctx) => {
          fs.mkdirSync(holdsDir(runtime.store), { recursive: true });
          fs.writeFileSync(
            path.join(holdsDir(runtime.store), `${CONCERN_ID}.yaml`),
            yaml.stringify({ slugs: [], goal: false, closed: "already fixed" }),
            "utf8",
          );
          ctx.writeOutcome(
            outcome({
              summary: "closed the stale concern",
              stallRoutes: [
                { slug: "alpha", action: "leave", reason: "needs a ruling" },
              ],
            }),
          );
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "pm" }) },
      );
      await runStallPm(runtime, {
        iteration: 1,
        state,
        slugs: ["alpha"],
        cwd: runtime.paths.goalCheckout,
      });
      expect(await unmarkedConcerns(runtime)).toEqual([]);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);
});
