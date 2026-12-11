import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import yaml from "yaml";
import { recordedConcernId } from "../../src/core/concerns.js";
import {
  FakeHarness,
  type FakeTurnHandler,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { runBoundary } from "../../src/kernel/boundary.js";
import {
  contextPackRelPath,
  formatOpenConcern,
  openConcerns,
} from "../../src/kernel/context-pack.js";
import { derive } from "../../src/kernel/derive.js";
import { holdsDir, readHolds } from "../../src/kernel/mailbox.js";
import {
  PLAN_CHECK_STEP,
  runPlanCheck,
  validatePlanCheck,
} from "../../src/kernel/plan-check.js";
import {
  briefConcernIds,
  openConcernLines,
} from "../../src/kernel/plan-check-concerns.js";
import { FOLD_VALIDITY_ASK } from "../../src/kernel/pm/concern-fold.js";
import { runStallPm } from "../../src/kernel/pm.js";
import { parseTaskFile, renderTaskFile } from "../../src/kernel/tasks.js";
import type { KernelRuntime } from "../../src/kernel/types.js";
import { scriptBoundaryFollowThrough } from "./boundary-helpers.js";
import { raisedRecord, reopenedRecord } from "./concerns-funnel-helpers.js";
import { task } from "./helpers.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  setupFlowRepo,
  whenTurn,
  writeTask,
} from "./s2-helpers.js";
import { PLAN } from "./steer-holds-helpers.js";
import { outcome } from "./test-env.js";

const ALIASES = {
  architect: { harness: "fake", model: "fake-architect" },
  pm: { harness: "fake", model: "fake-pm" },
  implementer: { harness: "fake", model: "fake-impl" },
  reviewer: { harness: "fake", model: "fake-review" },
  steward: { harness: "fake", model: "fake-steward" },
  "plan-checker": { harness: "fake", model: "fake-check" },
  intent: { harness: "fake", model: "fake-intent" },
  "plan-reviewer": { harness: "fake", model: "fake-plan-review" },
  "pack-preparer": { harness: "fake", model: "fake-pack-prep" },
};

const A_TEXT = "the retry window drops head names";
const B_TEXT = "the cache never invalidates";
const C_TEXT = "the interface changes across layers";
const A = { kind: "risk", calibration: "architect", text: A_TEXT } as const;
const B = { kind: "risk", calibration: "architect", text: B_TEXT } as const;
const C = { kind: "risk", calibration: "architect", text: C_TEXT } as const;
const A_ID = recordedConcernId(A);
const B_ID = recordedConcernId(B);
const C_ID = recordedConcernId(C);

describe("checker concern brief", () => {
  const records = [raisedRecord(1, "beta", A, B, C)];
  const tasks = [task("beta"), task("overlap", { concerns: [A_ID] })];
  const holds = [
    {
      steer: B_ID,
      slugs: [],
      goal: false,
      closed: "fixed on head",
      closedSeq: 1,
    },
  ];

  it("lists every concern with the PM's mark", () => {
    const brief = openConcernLines(records, tasks, holds);
    expect(brief).toContain(`${A_TEXT} · folded into overlap`);
    expect(brief).toContain(`${B_TEXT} · closed as stale: fixed on head`);
    expect(brief).toContain(`- ${C_ID} [risk/architect]: ${C_TEXT} — `);
    expect(briefConcernIds(records, tasks)).toEqual(
      new Set([A_ID, B_ID, C_ID]),
    );
  });

  it("keeps a re-raised close closed and shows a reopened fold as open again", () => {
    const again = openConcernLines(
      [...records, raisedRecord(2, "gamma", B)],
      tasks,
      holds,
    );
    expect(again).toContain(B_ID);
    expect(again).toContain(B_TEXT);
    expect(again).toContain("closed as stale");
    const unmarked = openConcernLines(
      [...records, reopenedRecord(2, A_ID)],
      tasks,
      holds,
    );
    expect(unmarked).toContain(`- ${A_ID} [risk/architect]: ${A_TEXT} — `);
    expect(unmarked).not.toContain("folded into");
  });

  it("renders holds and the PM's mark on one line", () => {
    const [concern] = openConcerns([raisedRecord(1, "beta", A)]);
    expect(formatOpenConcern(concern!, ["gamma"], "folded into gamma")).toBe(
      `- ${A_ID} [risk/architect]: ${A_TEXT} · holds gamma · folded into gamma — beta implement r1`,
    );
  });
});

describe("checker concern entries", () => {
  const plan = "# Plan\n\n- beta — Beta.\n";
  const check = (entry: {
    id?: string;
    action: "resolve" | "task" | "reopen";
    slug?: string;
  }) =>
    outcome({
      planCheck: {
        verdict: "architect",
        evidence: [],
        followUps: [],
        concerns: [{ id: A_ID, reason: "checked", ...entry }],
      },
    });
  const known = new Set([A_ID]);

  it("accepts a reopen and refuses an unknown id or a slug-carrying reopen", () => {
    expect(
      validatePlanCheck([plan], check({ action: "reopen" }), known),
    ).toEqual([]);
    expect(
      validatePlanCheck(
        [plan],
        check({ action: "reopen", id: "c-ghost" }),
        known,
      ),
    ).toEqual([
      'concern id "c-ghost" is not an open concern; name an id from the brief\'s concern list',
    ]);
    expect(
      validatePlanCheck(
        [plan],
        check({ action: "reopen", slug: "beta" }),
        known,
      ),
    ).toEqual([`concern ${A_ID} action reopen takes no slug; drop "beta"`]);
  });
});

describe("checker turn with PM marks", () => {
  it("briefs the checker with the folded and closed marks", async () => {
    const { repo, goal } = setupFlowRepo({ aliases: ALIASES });
    try {
      const harness = new FakeHarness({ id: "fake" });
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      await writeTask(runtime, task("beta", { scope: ["beta.txt"] }));
      await writeTask(runtime, task("gamma", { concerns: [A_ID] }));
      fs.writeFileSync(
        path.join(runtime.store.goalDir, "plan.md"),
        "# Plan\n\n- beta — Beta.\n",
        "utf8",
      );
      await runtime.store.appendRecord(
        {
          iteration: 1,
          slug: "beta",
          step: "implement",
          round: 1,
          actor: "agent",
        },
        {
          ok: true,
          outcome: outcome({
            summary: "beta shipped with risks",
            concerns: [A, B],
          }),
        },
      );
      fs.mkdirSync(holdsDir(runtime.store), { recursive: true });
      fs.writeFileSync(
        path.join(holdsDir(runtime.store), `${B_ID}.yaml`),
        yaml.stringify({ slugs: [], goal: false, closed: "fixed on head" }),
        "utf8",
      );
      let prompt = "";
      harness.script(
        (req, ctx) => {
          prompt = req.prompt;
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
      await runPlanCheck(runtime, {
        iteration: 1,
        round: 1,
        state: derive(
          await runtime.store.listTasks(),
          await runtime.store.listRecords(),
          runtime.configs.process.flows,
        ),
      });
      expect(prompt).toContain(`${A_TEXT} · folded into gamma`);
      expect(prompt).toContain(`${B_TEXT} · closed as stale: fixed on head`);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);
});

describe("checker concern chain", () => {
  async function setup() {
    const { repo, goal } = setupFlowRepo({ aliases: ALIASES });
    const harness = new FakeHarness({ id: "fake" });
    const runtime = await makeRuntime(repo, goal, { fake: harness });
    fs.writeFileSync(path.join(runtime.store.goalDir, "plan.md"), PLAN, "utf8");
    await writeTask(runtime, task("overlap", { scope: ["overlap.txt"] }));
    await writeTask(runtime, task("raiser", { scope: ["raiser.txt"] }));
    return { repo, harness, runtime };
  }

  async function stateOf(runtime: KernelRuntime) {
    return derive(
      await runtime.store.listTasks(),
      await runtime.store.listRecords(),
      runtime.configs.process.flows,
    );
  }

  async function briefOf(runtime: KernelRuntime): Promise<string> {
    return openConcernLines(
      await runtime.store.listRecords(),
      await runtime.store.listTasks(),
      (await readHolds(runtime.store)).holds,
    );
  }

  function checkTurn(
    onPrompt: (prompt: string) => void,
    concerns: object[] = [],
  ): FakeTurnHandler {
    return (req, ctx) => {
      onPrompt(req.prompt);
      ctx.writeOutcome(
        outcome({
          summary: "checked",
          planCheck: {
            verdict: "architect",
            evidence: [],
            followUps: [],
            concerns,
          },
        }),
      );
      return fakeTurnResult(req);
    };
  }

  it("folds, reopens and escalates: only the escalated concern reaches the architect pack", async () => {
    const { repo, harness, runtime } = await setup();
    try {
      await runtime.store.appendRecord(
        {
          iteration: 1,
          slug: "raiser",
          step: "implement",
          round: 1,
          actor: "agent",
        },
        {
          ok: true,
          outcome: outcome({
            summary: "raiser shipped with three risks",
            concerns: [A, B, C],
          }),
        },
      );

      let pmPrompt = "";
      harness.script(
        (req, ctx) => {
          pmPrompt = req.prompt;
          const file = path.join(runtime.store.tasksDir, "overlap.md");
          const current = parseTaskFile(
            fs.readFileSync(file, "utf8"),
            "overlap",
          );
          fs.writeFileSync(
            file,
            renderTaskFile({
              ...current,
              concerns: [A_ID],
              body: `${current.body}\n\nFolded ${A_ID}: ${A_TEXT}. ${FOLD_VALIDITY_ASK}.`,
            }),
            "utf8",
          );
          fs.mkdirSync(holdsDir(runtime.store), { recursive: true });
          fs.writeFileSync(
            path.join(holdsDir(runtime.store), `${B_ID}.yaml`),
            yaml.stringify({ slugs: [], goal: false, closed: "fixed on head" }),
            "utf8",
          );
          ctx.writeOutcome(
            outcome({ summary: "folded A, closed B, forwarded C" }),
          );
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "pm" }) },
      );
      await runStallPm(runtime, {
        iteration: 1,
        state: await stateOf(runtime),
        slugs: [],
        cwd: runtime.paths.goalCheckout,
      });

      // The fold lands in the overlapping pending task with text and ask.
      expect(pmPrompt).toContain(FOLD_VALIDITY_ASK);
      const folded = parseTaskFile(
        fs.readFileSync(
          path.join(runtime.store.tasksDir, "overlap.md"),
          "utf8",
        ),
        "overlap",
      );
      expect(folded.concerns).toEqual([A_ID]);
      expect(folded.body).toContain(A_TEXT);
      expect(folded.body).toContain(FOLD_VALIDITY_ASK);
      const close = yaml.parse(
        fs.readFileSync(
          path.join(holdsDir(runtime.store), `${B_ID}.yaml`),
          "utf8",
        ),
      );
      expect(close.closedSeq).toBe(1);

      // The checker sees every concern with the PM's mark.
      let first = "";
      harness.script(
        checkTurn((text) => (first = text)),
        {
          when: whenTurn({ step: PLAN_CHECK_STEP }),
        },
      );
      await runPlanCheck(runtime, {
        iteration: 1,
        round: 1,
        state: await stateOf(runtime),
      });
      expect(first).toContain(`${A_TEXT} · folded into overlap`);
      expect(first).toContain(`${B_TEXT} · closed as stale: fixed on head`);
      expect(first).toContain(`- ${C_ID} [risk/architect]: ${C_TEXT} — `);

      // B raised again by a later record stays stale-closed; overlap lands addressing A.
      await runtime.store.appendRecord(
        {
          iteration: 1,
          slug: "raiser",
          step: "implement",
          round: 2,
          actor: "agent",
        },
        {
          ok: true,
          outcome: outcome({
            summary: "raiser still sees the stale cache",
            concerns: [B],
          }),
        },
      );
      await runtime.store.appendRecord(
        {
          iteration: 1,
          slug: "overlap",
          step: "implement",
          round: 1,
          actor: "agent",
        },
        {
          ok: true,
          outcome: outcome({
            summary: `addressed the folded concern: ${A_TEXT}`,
            concerns: [],
          }),
        },
      );
      await runtime.store.appendRecord(
        {
          iteration: 1,
          slug: "overlap",
          step: "merge",
          round: 1,
          actor: "script",
        },
        { ok: true },
      );
      expect(await briefOf(runtime)).not.toContain("folded into");
      expect(await briefOf(runtime)).toContain("closed as stale");

      // The checker resolves B and escalates C by leaving it out.
      let second = "";
      harness.script(
        checkTurn(
          (text) => (second = text),
          [
            {
              id: B_ID,
              action: "resolve",
              reason: "the cache now invalidates",
            },
          ],
        ),
        { when: whenTurn({ step: PLAN_CHECK_STEP }) },
      );
      const checked = await runPlanCheck(runtime, {
        iteration: 1,
        round: 2,
        state: await stateOf(runtime),
      });
      expect(checked.verdict).toBe("architect");
      expect(second).toContain(
        `- ${B_ID} [risk/architect] x2: ${B_TEXT} · closed as stale: fixed on head`,
      );
      expect(second).not.toContain(
        `- ${B_ID} [risk/architect] x2: ${B_TEXT} — `,
      );
      expect(second).toContain(`- ${C_ID} [risk/architect]: ${C_TEXT} — `);
      expect(second).not.toContain(A_TEXT);

      // Only the escalated concern reaches the architect pack.
      scriptBoundaryFollowThrough(harness, runtime);
      const boundary = await runBoundary(runtime, {
        relaunch: false,
        iteration: 2,
      });
      expect(boundary.decision).toBe("continue");
      const pack = fs.readFileSync(
        path.join(runtime.store.goalDir, contextPackRelPath(2)),
        "utf8",
      );
      const forwarded = pack.slice(
        pack.indexOf("## Forwarded concerns"),
        pack.indexOf("## Debt register"),
      );
      expect(forwarded).toContain(C_TEXT);
      expect(forwarded).not.toContain(A_TEXT);
      expect(forwarded).not.toContain(B_TEXT);
      expect(forwarded.match(/^- \[/gm)).toHaveLength(1);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 120_000);
});
