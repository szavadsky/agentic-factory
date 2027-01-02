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
  TECH_LEAD_STEP,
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
import {
  raisedRecord,
  recordReviewAnswer,
  reopenedRecord,
} from "./concern-fixtures.js";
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
import { promptWithFolder } from "./launch-folder-helpers.js";

const ALIASES = {
  architect: { harness: "fake", model: "fake-architect" },
  pm: { harness: "fake", model: "fake-pm" },
  implementer: { harness: "fake", model: "fake-impl" },
  reviewer: { harness: "fake", model: "fake-review" },
  steward: { harness: "fake", model: "fake-steward" },
  "tech-lead": { harness: "fake", model: "fake-check" },
  intent: { harness: "fake", model: "fake-intent" },
  "plan-reviewer": { harness: "fake", model: "fake-plan-review" },
  "pack-preparer": { harness: "fake", model: "fake-pack-prep" },
};

const A_TEXT = "the retry window drops head names";
const B_TEXT = "the cache never invalidates";
const C_TEXT = "the interface changes across layers";
const A = { kind: "risk", text: A_TEXT } as const;
const B = { kind: "risk", text: B_TEXT } as const;
const C = { kind: "risk", text: C_TEXT } as const;
const A_ID = recordedConcernId(A);
const B_ID = recordedConcernId(B);
const C_ID = recordedConcernId(C);

describe("tech lead concern brief", () => {
  const records = [raisedRecord(1, "beta", A, B, C)];
  const tasks = [task("beta"), task("overlap", { concerns: [A_ID] })];
  const holds = [
    {
      steer: B_ID,
      slugs: [],
      goal: false,
      closed: "fixed on head",
    },
  ];

  it("lists only the undisposed concern; folded and closed leave the brief", () => {
    const brief = openConcernLines(records, tasks, holds);
    expect(brief).toContain(`- ${C_ID} [risk]: ${C_TEXT} — `);
    expect(brief).not.toContain(A_TEXT);
    expect(brief).not.toContain(B_TEXT);
    expect(briefConcernIds(records, tasks, holds)).toEqual(new Set([C_ID]));
  });

  it("keeps a re-raised close closed and shows a reopened fold as open again", () => {
    const again = openConcernLines(
      [...records, raisedRecord(2, "gamma", B)],
      tasks,
      holds,
    );
    expect(again).not.toContain(B_ID);
    expect(again).not.toContain(B_TEXT);
    const unmarked = openConcernLines(
      [...records, reopenedRecord(2, A_ID)],
      tasks,
      holds,
    );
    expect(unmarked).toContain(`- ${A_ID} [risk]: ${A_TEXT} — `);
    expect(unmarked).not.toContain("folded into");
  });

  it("renders holds on the concern line", () => {
    const [concern] = openConcerns([raisedRecord(1, "beta", A)]);
    expect(formatOpenConcern(concern!, ["gamma"])).toBe(
      `- ${A_ID} [risk]: ${A_TEXT} · holds gamma — beta implement r1`,
    );
  });
});

describe("tech lead concern entries", () => {
  const plan = "# Plan\n\n- beta — Beta.\n";
  const check = (entry: {
    id?: string;
    action: "resolve" | "task" | "reopen" | "dismiss" | "architect";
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
      "concern id \"c-ghost\" is not in the brief's concern list; name an id from the brief's list",
    ]);
    expect(
      validatePlanCheck(
        [plan],
        check({ action: "reopen", slug: "beta" }),
        known,
      ),
    ).toEqual([`concern ${A_ID} action reopen takes no slug; drop "beta"`]);
  });

  it("accepts a dismiss and refuses a slug-carrying dismiss", () => {
    expect(
      validatePlanCheck([plan], check({ action: "dismiss" }), known),
    ).toEqual([]);
    expect(
      validatePlanCheck(
        [plan],
        check({ action: "dismiss", slug: "beta" }),
        known,
      ),
    ).toEqual([`concern ${A_ID} action dismiss takes no slug; drop "beta"`]);
  });

  it("accepts an architect escalation and refuses a slug-carrying one", () => {
    expect(
      validatePlanCheck([plan], check({ action: "architect" }), known),
    ).toEqual([]);
    expect(
      validatePlanCheck(
        [plan],
        check({ action: "architect", slug: "beta" }),
        known,
      ),
    ).toEqual([`concern ${A_ID} action architect takes no slug; drop "beta"`]);
  });
});

describe("tech lead turn with PM marks", () => {
  it("briefs the tech lead with only undisposed concerns", async () => {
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
            ending: { ending: "integrate" },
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
          prompt = promptWithFolder(req);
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
        { when: whenTurn({ step: TECH_LEAD_STEP }) },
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
      expect(prompt).not.toContain(A_TEXT);
      expect(prompt).not.toContain(B_TEXT);
    } finally {
      cleanupFlowRepo(repo);
    }
  });
});

describe("tech lead concern chain", () => {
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
      onPrompt(promptWithFolder(req));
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

  it("folds, closes and escalates: only the escalated concern reaches the architect pack", async () => {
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
            ending: { ending: "integrate" },
            summary: "raiser shipped with three risks",
            concerns: [A, B, C],
          }),
        },
      );
      await recordReviewAnswer(runtime, "raiser");

      let pmPrompt = "";
      harness.script(
        (req, ctx) => {
          pmPrompt = promptWithFolder(req);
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
          fs.writeFileSync(
            path.join(holdsDir(runtime.store), `${C_ID}.yaml`),
            yaml.stringify({ slugs: [], goal: false }),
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
      expect(
        yaml.parse(
          fs.readFileSync(
            path.join(holdsDir(runtime.store), `${B_ID}.yaml`),
            "utf8",
          ),
        ),
      ).toMatchObject({ slugs: [], goal: false, closed: "fixed on head" });

      // The tech lead is briefed with only the undisposed concern.
      let first = "";
      harness.script(
        checkTurn((text) => (first = text)),
        {
          when: whenTurn({ step: TECH_LEAD_STEP }),
        },
      );
      await runPlanCheck(runtime, {
        iteration: 1,
        round: 1,
        state: await stateOf(runtime),
      });
      expect(first).toContain(`- ${C_ID} [risk]: ${C_TEXT} — `);
      expect(first).not.toContain(A_TEXT);
      expect(first).not.toContain(B_TEXT);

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
            ending: { ending: "integrate" },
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
            ending: { ending: "integrate" },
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
      expect(await briefOf(runtime)).toContain(C_TEXT);
      expect(await briefOf(runtime)).not.toContain(B_TEXT);
      expect(await briefOf(runtime)).not.toContain("closed as stale");

      // The tech lead is briefed with only the escalated concern again.
      let second = "";
      harness.script(
        checkTurn((text) => (second = text)),
        { when: whenTurn({ step: TECH_LEAD_STEP }) },
      );
      const checked = await runPlanCheck(runtime, {
        iteration: 1,
        round: 2,
        state: await stateOf(runtime),
      });
      expect(checked.verdict).toBe("architect");
      expect(second).toContain(`- ${C_ID} [risk]: ${C_TEXT} — `);
      expect(second).not.toContain(A_TEXT);
      expect(second).not.toContain(B_TEXT);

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
      const openForwarded = forwarded
        .split("\n")
        .filter((line) => line.startsWith("- ["));
      expect(openForwarded).toHaveLength(1);
      expect(openForwarded[0]).toContain(C_TEXT);
      expect(openForwarded[0]).not.toContain(A_TEXT);
      expect(openForwarded[0]).not.toContain(B_TEXT);
    } finally {
      cleanupFlowRepo(repo);
    }
  });
});
