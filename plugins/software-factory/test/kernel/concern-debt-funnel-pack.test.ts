import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import yaml from "yaml";
import { recordedConcernId } from "../../src/core/concerns.js";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { runBoundary } from "../../src/kernel/boundary.js";
import { writeEpicPack } from "../../src/kernel/boundary-consult.js";
import { contextPackRelPath } from "../../src/kernel/context-pack.js";
import { derive, openDebts } from "../../src/kernel/derive.js";
import { runDispatch } from "../../src/kernel/dispatch.js";
import { stallStageNeeds } from "../../src/kernel/dispatch-holds.js";
import { holdsDir } from "../../src/kernel/mailbox.js";
import { goalPlan } from "../../src/kernel/plan-file.js";
import { PLAN_CHECK_STEP } from "../../src/kernel/plan-check.js";
import { openConcernBrief } from "../../src/kernel/pm/prompts.js";
import {
  ownedDebts,
  runStallPm,
  unmarkedConcerns,
  unmarkedDebts,
} from "../../src/kernel/pm.js";
import { scriptMeta } from "../../src/kernel/record.js";
import { parseTaskFile, renderTaskFile } from "../../src/kernel/tasks.js";
import type { KernelRuntime } from "../../src/kernel/types.js";
import { noBound } from "../helpers/consult-bound.js";
import { scriptBoundaryFollowThrough } from "./boundary-helpers.js";
import { cause, task } from "./helpers.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  setupFlowRepo,
  whenTurn,
  writeTask,
} from "./s2-helpers.js";
import { PLAN } from "./steer-holds-helpers.js";
import { outcome } from "./test-env.js";

const DEBT = {
  kind: "debt" as const,
  calibration: "architect" as const,
  text: "tidy the local helper",
};
const STALE = {
  kind: "risk" as const,
  calibration: "architect" as const,
  text: "old note",
};
const CROSS = {
  kind: "risk" as const,
  calibration: "architect" as const,
  text: "the interface changes across layers",
};

const meta = { iteration: 1, round: 1 };

async function raise(
  runtime: KernelRuntime,
  slug: string,
  ...concerns: object[]
) {
  await runtime.store.appendRecord(
    { ...meta, slug, step: "implement", actor: "agent" },
    {
      ok: true,
      outcome: outcome({
        summary: `${slug} shipped`,
        concerns: concerns as never,
      }),
    },
  );
}

async function debtId(runtime: KernelRuntime): Promise<string> {
  const [debt] = openDebts(await runtime.store.listRecords());
  if (!debt?.id) throw new Error("the raised debt is not in the register");
  return debt.id;
}

function closeHold(runtime: KernelRuntime, id: string, closed: string) {
  fs.mkdirSync(holdsDir(runtime.store), { recursive: true });
  fs.writeFileSync(
    path.join(holdsDir(runtime.store), `${id}.yaml`),
    yaml.stringify({ slugs: [], goal: false, closed }),
    "utf8",
  );
}

async function packAt(
  runtime: KernelRuntime,
  harness: FakeHarness,
  iteration: number,
) {
  scriptBoundaryFollowThrough(harness, runtime);
  const boundary = await runBoundary(runtime, { relaunch: false, iteration });
  expect(boundary.decision).toBe("continue");
  return fs.readFileSync(
    path.join(runtime.store.goalDir, contextPackRelPath(iteration)),
    "utf8",
  );
}

async function dataAt(
  runtime: KernelRuntime,
  rel: string,
): Promise<{ forwarded: { text: string }[]; debts: { text: string }[] }> {
  return JSON.parse(
    fs.readFileSync(path.join(runtime.store.goalDir, rel), "utf8"),
  ) as { forwarded: { text: string }[]; debts: { text: string }[] };
}

function setupGoalPlan(runtime: KernelRuntime) {
  fs.writeFileSync(path.join(runtime.store.goalDir, "plan.md"), PLAN, "utf8");
}

function foldDebtInPm(
  harness: FakeHarness,
  runtime: KernelRuntime,
  slug: string,
  id: string,
) {
  harness.script(
    (req, ctx) => {
      const file = path.join(runtime.store.tasksDir, `${slug}.md`);
      const current = parseTaskFile(fs.readFileSync(file, "utf8"), slug);
      fs.writeFileSync(
        file,
        renderTaskFile({ ...current, concerns: [id] }),
        "utf8",
      );
      ctx.writeOutcome(outcome({ summary: `folded ${id} into ${slug}` }));
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: "pm" }) },
  );
}

describe("architect pack funnel", () => {
  it("folds debt via the PM turn, omits handled concerns from the pack, and returns the debt to PM and pack on cancel", async () => {
    const { repo, goal } = setupFlowRepo({});
    try {
      const harness = new FakeHarness({ id: "fake" });
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      setupGoalPlan(runtime);
      await writeTask(runtime, task("owner", { scope: ["owner.txt"] }));
      await raise(runtime, "raiser", DEBT, STALE, CROSS);
      const id = await debtId(runtime);
      closeHold(runtime, recordedConcernId(STALE), "fixed on head");
      foldDebtInPm(harness, runtime, "owner", id);
      await runStallPm(runtime, {
        iteration: 1,
        state: derive(
          await runtime.store.listTasks(),
          await runtime.store.listRecords(),
          runtime.configs.process.flows,
        ),
        slugs: [],
        cwd: runtime.paths.goalCheckout,
      });

      const pack = await packAt(runtime, harness, 2);
      const forwarded = pack.slice(
        pack.indexOf("## Forwarded concerns"),
        pack.indexOf("## Debt register"),
      );
      expect(
        forwarded.includes(CROSS.text) || forwarded.includes("(#forwarded)"),
      ).toBe(true);
      expect(forwarded).not.toContain(DEBT.text);
      expect(forwarded).not.toContain(STALE.text);
      expect(forwarded).not.toContain("handled below");
      const data = await dataAt(runtime, "iterations/2/context-data.json");
      expect(data.forwarded.map((entry) => entry.text)).toEqual([CROSS.text]);
      expect(data.debts.map((entry) => entry.text)).toEqual([]);
      const packRegister = pack.slice(pack.indexOf("## Debt register"));
      expect(packRegister).toContain("- none open");
      expect(packRegister).not.toContain(DEBT.text);

      await runtime.store.appendRecord(
        { ...meta, slug: "owner", step: "cancel", actor: "script" },
        { ok: true },
      );
      const backDebts = await unmarkedDebts(runtime);
      expect(backDebts.map((debt) => debt.id)).toEqual([id]);
      expect(openConcernBrief([], backDebts)).toContain(DEBT.text);

      const back = await packAt(runtime, harness, 3);
      const register = back.slice(back.indexOf("## Debt register"));
      expect(
        register.includes(DEBT.text) || register.includes("1 open debt"),
      ).toBe(true);
      expect(back).not.toContain("handled below");
      const backData = await dataAt(runtime, "iterations/3/context-data.json");
      expect(backData.debts.map((debt) => debt.text)).toContain(DEBT.text);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);

  it("omits owned debt and closed stale holds from the epic pack", async () => {
    const { repo, goal } = setupFlowRepo({});
    try {
      const harness = new FakeHarness({ id: "fake" });
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      setupGoalPlan(runtime);
      const planPath = path.join(runtime.store.goalDir, "epics/e1.md");
      fs.mkdirSync(path.dirname(planPath), { recursive: true });
      fs.writeFileSync(planPath, PLAN, "utf8");
      await raise(runtime, "e1.raiser", DEBT, STALE, CROSS);
      const id = await debtId(runtime);
      const tasks = [
        task("e1.raiser", { epic: "e1", scope: ["r.txt"] }),
        task("e1.owner", { epic: "e1", concerns: [id], scope: ["o.txt"] }),
      ];
      for (const entry of tasks) await writeTask(runtime, entry);
      closeHold(runtime, recordedConcernId(STALE), "fixed on head");
      const records = await runtime.store.listRecords();
      const rel = await writeEpicPack(runtime, {
        iteration: 2,
        epic: "e1",
        goalPlanFile: goalPlan(runtime.store.goalDir),
        turn: "subarchitect",
        pass: "report",
        records,
        tasks,
        state: derive(tasks, records, runtime.configs.process.flows),
        planText: PLAN,
      });
      const pack = fs.readFileSync(
        path.join(runtime.store.goalDir, rel),
        "utf8",
      );
      const forwarded = pack.slice(
        pack.indexOf("## Forwarded concerns"),
        pack.indexOf("## Debt register"),
      );
      expect(forwarded).toContain("1 forwarded concern");
      expect(forwarded).toContain("(#forwarded)");
      expect(forwarded).not.toContain(DEBT.text);
      expect(forwarded).not.toContain(STALE.text);
      expect(forwarded).not.toContain("handled below");
      const epicData = await dataAt(
        runtime,
        "iterations/2/epics/e1/context-data.json",
      );
      expect(epicData.forwarded.map((entry) => entry.text)).toEqual([
        CROSS.text,
      ]);
      expect(epicData.debts.map((entry) => entry.text)).toEqual([]);
      const epicRegister = pack.slice(pack.indexOf("## Debt register"));
      expect(epicRegister).toContain("- none open");
      expect(epicRegister).not.toContain(DEBT.text);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);

  it("drops a debt the checker closes from the next pack", async () => {
    const { repo, goal } = setupFlowRepo({});
    try {
      const harness = new FakeHarness({ id: "fake" });
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      setupGoalPlan(runtime);
      await raise(runtime, "raiser", DEBT);
      const id = await debtId(runtime);
      await packAt(runtime, harness, 2);
      const firstData = await dataAt(runtime, "iterations/2/context-data.json");
      expect(firstData.debts.map((debt) => debt.text)).toContain(DEBT.text);

      await runtime.store.appendRecord(
        { ...meta, slug: undefined, step: PLAN_CHECK_STEP, actor: "agent" },
        {
          ok: true,
          outcome: outcome({
            summary: "checked",
            planCheck: {
              verdict: "architect",
              evidence: [],
              followUps: [],
              concerns: [],
            },
            debtClosed: [{ id, reason: "the helper is gone" }],
          }),
        },
      );
      expect(await packAt(runtime, harness, 3)).not.toContain(DEBT.text);
      const closedData = await dataAt(
        runtime,
        "iterations/3/context-data.json",
      );
      expect(closedData.debts.map((debt) => debt.text)).not.toContain(
        DEBT.text,
      );
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);
});

describe("debt-only concerns turn", () => {
  it("renders the register for the PM when no concern is open", () => {
    const brief = openConcernBrief(
      [],
      [
        {
          id: "r1#1",
          text: DEBT.text,
          calibration: "architect",
          source: "raiser implement r1",
          iteration: 1,
          seq: 1,
        },
      ],
    );
    expect(brief).toContain("debt register");
    expect(brief).toContain(DEBT.text);
  });

  it("runs concerns and stall-concerns PM turns with the debt register", async () => {
    const { repo, goal } = setupFlowRepo({});
    try {
      const harness = new FakeHarness({ id: "fake" });
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      setupGoalPlan(runtime);
      await writeTask(runtime, task("alpha", { scope: ["alpha.txt"] }));
      await raise(runtime, "raiser", DEBT);
      const prompts: string[] = [];
      harness.script(
        (req, ctx) => {
          prompts.push(req.prompt);
          ctx.writeOutcome(
            outcome({
              summary: "judged the debt in stall-concerns",
              stallRoutes: [
                { slug: "alpha", action: "leave", reason: "needs a ruling" },
              ],
            }),
          );
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "pm" }) },
      );
      await runtime.store.appendRecord(
        scriptMeta(1, "park", { slug: "alpha", round: 1 }),
        { ok: true, cause: cause("blocked: alpha stuck") },
      );
      await runStallPm(runtime, {
        iteration: 1,
        state: derive(
          await runtime.store.listTasks(),
          await runtime.store.listRecords(),
          runtime.configs.process.flows,
        ),
        slugs: ["alpha"],
        cwd: runtime.paths.goalCheckout,
      });
      expect(prompts[0]).toContain("## Concerns");
      expect(prompts[0]).toContain("## Stall");
      expect(prompts[0]).toContain(DEBT.text);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);

  it("starts a concerns-only PM turn from dispatch on open debt and avoids re-running once forwarded", async () => {
    const { repo, goal } = setupFlowRepo({});
    try {
      const harness = new FakeHarness({ id: "fake" });
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      setupGoalPlan(runtime);
      await writeTask(
        runtime,
        task("alpha", { deps: ["missing"], scope: ["alpha.txt"] }),
      );
      await raise(runtime, "raiser", DEBT);
      await runtime.store.appendRecord(
        { ...meta, slug: "raiser", step: "merge", actor: "script" },
        { ok: true },
      );

      let pmPrompt = "";
      let pmTurns = 0;
      harness.script(
        (req, ctx) => {
          pmTurns += 1;
          pmPrompt = req.prompt;
          ctx.writeOutcome(outcome({ summary: "forwarded debt to architect" }));
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "pm" }) },
      );
      harness.script(
        (req, ctx) => {
          ctx.writeOutcome(
            outcome({
              summary: "checked",
              planCheck: {
                verdict: "architect",
                evidence: [],
                followUps: [],
                concerns: [],
              },
            }),
          );
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: PLAN_CHECK_STEP }) },
      );

      const dispatched = await runDispatch(runtime, {
        ...noBound,
        iteration: 1,
      });
      expect(dispatched.reason).toBe("boundary");
      expect(pmTurns).toBe(1);
      expect(pmPrompt).toContain("## Concerns");
      expect(pmPrompt).not.toContain("## Stall");
      expect(pmPrompt).toContain(DEBT.text);

      const records = await runtime.store.listRecords();
      const tasks = await runtime.store.listTasks();
      expect(openDebts(records, undefined, tasks).map((d) => d.text)).toEqual([
        DEBT.text,
      ]);
      const needs = await stallStageNeeds(
        runtime,
        derive(tasks, records, runtime.configs.process.flows),
        records,
        tasks,
        1,
      );
      expect(needs.run).toBe(false);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);

  it("shows a cited debt in the PM brief when no concern is listed", async () => {
    const { repo, goal } = setupFlowRepo({});
    try {
      const harness = new FakeHarness({ id: "fake" });
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      setupGoalPlan(runtime);
      await raise(runtime, "raiser", DEBT);
      const id = await debtId(runtime);
      await writeTask(runtime, task("owner", { concerns: [id] }));
      await writeTask(runtime, task("alpha", { scope: ["alpha.txt"] }));

      const concerns = await unmarkedConcerns(runtime);
      const debts = await unmarkedDebts(runtime);
      expect(concerns).toEqual([]);
      expect(debts).toEqual([]);
      const owned = await ownedDebts(runtime);
      expect(owned.map((entry) => entry.debt.id)).toEqual([id]);
      const brief = openConcernBrief(concerns, debts, owned);
      expect(brief).toContain(DEBT.text);
      expect(brief).toContain("owner");

      const prompts: string[] = [];
      harness.script(
        (req, ctx) => {
          prompts.push(req.prompt);
          ctx.writeOutcome(
            outcome({
              summary: "left the park; the owned debt stays visible",
              stallRoutes: [
                { slug: "alpha", action: "leave", reason: "needs a ruling" },
              ],
            }),
          );
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "pm" }) },
      );
      await runtime.store.appendRecord(
        scriptMeta(1, "park", { slug: "alpha", round: 1 }),
        { ok: true, cause: cause("blocked: alpha stuck") },
      );
      await runStallPm(runtime, {
        iteration: 1,
        state: derive(
          await runtime.store.listTasks(),
          await runtime.store.listRecords(),
          runtime.configs.process.flows,
        ),
        slugs: ["alpha"],
        cwd: runtime.paths.goalCheckout,
      });
      expect(prompts[0]).toContain("## Concerns");
      expect(prompts[0]).toContain(DEBT.text);
      expect(prompts[0]).toContain("owner");
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);
});
